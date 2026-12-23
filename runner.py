import json
import os
import re
import selectors
import shutil
import signal
import subprocess
import sys
import time
import uuid

MAX_REQUEST_BYTES = 4 * 1024 * 1024
MAX_FILES = 16
MAX_FILE_BYTES = 256 * 1024
MAX_TOTAL_FILE_BYTES = 512 * 1024
MAX_OUTPUT_BYTES = 64 * 1024
COMPILE_TIMEOUT_SECONDS = 20
RUN_TIMEOUT_SECONDS = 20
LANGUAGES = {"python", "cpp", "rust", "js"}
EXTENSIONS = {"python": ".py", "cpp": ".cpp", "rust": ".rs", "js": ".js"}


class RequestError(Exception):
    pass


def read_request():
    raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if len(raw) > MAX_REQUEST_BYTES:
        raise RequestError("Request is too large.")
    try:
        return json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RequestError("Request must be valid JSON.") from error


def safe_filename(name):
    if not isinstance(name, str) or not name or len(name) > 160:
        raise RequestError("Each file must have a valid name.")
    if name.startswith("/") or "\\" in name or "\x00" in name:
        raise RequestError("Absolute paths and backslashes are not allowed.")
    parts = name.split("/")
    if len(parts) > 6 or any(part in ("", ".", "..") for part in parts):
        raise RequestError("Invalid project file path.")
    if any(not all(char.isalnum() or char in "._-" for char in part) for part in parts):
        raise RequestError("Project paths may contain only letters, numbers, '.', '_' and '-'.")
    return name


def validate_request(payload):
    if not isinstance(payload, dict) or payload.get("language") not in LANGUAGES:
        raise RequestError("Choose Python, C++, Rust, or JavaScript.")
    files = payload.get("files")
    if not isinstance(files, list) or not 1 <= len(files) <= MAX_FILES:
        raise RequestError(f"Provide between 1 and {MAX_FILES} source files.")

    validated = []
    seen = set()
    total_bytes = 0
    for item in files:
        if not isinstance(item, dict):
            raise RequestError("Invalid source file.")
        name = safe_filename(item.get("name"))
        content = item.get("content")
        if not isinstance(content, str):
            raise RequestError("Source file contents must be text.")
        content_bytes = content.encode("utf-8")
        if len(content_bytes) > MAX_FILE_BYTES:
            raise RequestError(f"{name} exceeds the per-file size limit.")
        total_bytes += len(content_bytes)
        if total_bytes > MAX_TOTAL_FILE_BYTES:
            raise RequestError("The project exceeds the total source size limit.")
        if name in seen:
            raise RequestError(f"Duplicate project file: {name}")
        seen.add(name)
        validated.append((name, content_bytes))

    stdin = payload.get("stdin", "")
    if not isinstance(stdin, str) or len(stdin.encode("utf-8")) > 64 * 1024:
        raise RequestError("Standard input must be text under 64 KB.")
    return payload["language"], validated, stdin.encode("utf-8")


def write_project(files):
    root = f"/tmp/project-{uuid.uuid4().hex}"
    os.mkdir(root, 0o700)
    root_real = os.path.realpath(root)
    written = []
    for name, content in files:
        path = os.path.join(root, *name.split("/"))
        parent = os.path.dirname(path)
        os.makedirs(parent, mode=0o700, exist_ok=True)
        if os.path.commonpath((root_real, os.path.realpath(parent))) != root_real:
            raise RequestError("Project file path escapes the workspace.")
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, "wb") as target:
            target.write(content)
        written.append(path)
    return root, written


def collect_process(process, stdin, timeout_seconds):
    selector = selectors.DefaultSelector()
    os.set_blocking(process.stdout.fileno(), False)
    os.set_blocking(process.stderr.fileno(), False)
    selector.register(process.stdout, selectors.EVENT_READ, "stdout")
    selector.register(process.stderr, selectors.EVENT_READ, "stderr")

    input_stream = process.stdin
    os.set_blocking(input_stream.fileno(), False)
    if stdin:
        selector.register(input_stream, selectors.EVENT_WRITE, "stdin")
    else:
        input_stream.close()

    input_offset = 0
    outputs = {"stdout": bytearray(), "stderr": bytearray()}
    total_output = 0
    output_truncated = False
    timed_out = False
    started = time.monotonic()

    while selector.get_map() or process.poll() is None:
        elapsed = time.monotonic() - started
        if elapsed >= timeout_seconds:
            timed_out = True
            break
        for key, _ in selector.select(min(0.1, timeout_seconds - elapsed)):
            stream = key.fileobj
            if key.data == "stdin":
                try:
                    written = os.write(stream.fileno(), stdin[input_offset:input_offset + 65536])
                    input_offset += written
                except BlockingIOError:
                    continue
                except BrokenPipeError:
                    input_offset = len(stdin)
                if input_offset >= len(stdin):
                    selector.unregister(stream)
                    stream.close()
                continue

            try:
                chunk = os.read(stream.fileno(), 8192)
            except BlockingIOError:
                continue
            if not chunk:
                selector.unregister(stream)
                stream.close()
                continue
            remaining = MAX_OUTPUT_BYTES - total_output
            if remaining > 0:
                outputs[key.data].extend(chunk[:remaining])
                total_output += min(len(chunk), remaining)
            if len(chunk) > remaining:
                output_truncated = True
                break

        if output_truncated:
            break

    if timed_out or output_truncated:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()

    for key in list(selector.get_map().values()):
        try:
            selector.unregister(key.fileobj)
            key.fileobj.close()
        except (KeyError, OSError):
            pass
    selector.close()
    return {
        "stdout": outputs["stdout"].decode("utf-8", errors="replace"),
        "stderr": outputs["stderr"].decode("utf-8", errors="replace"),
        "exitCode": 124 if timed_out else process.returncode,
        "timedOut": timed_out,
        "outputTruncated": output_truncated,
    }


def run_command(command, cwd, stdin, timeout_seconds, phase):
    started = time.monotonic()
    process = subprocess.Popen(
        command,
        cwd=cwd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
        close_fds=True,
    )
    result = collect_process(process, stdin, timeout_seconds)
    result["phase"] = phase
    result["durationMs"] = round((time.monotonic() - started) * 1000)
    return result


def main_source(language, written):
    extension = EXTENSIONS[language]
    return next(
        (path for path in written if os.path.basename(path).lower() == f"main{extension}"),
        next((path for path in written if path.lower().endswith(extension)), written[0]),
    )


def wrap_cpp_snippet(source_path, root):
    with open(source_path, encoding="utf-8") as source_file:
        source = source_file.read()
    if re.search(r"\bmain\s*\(", source):
        return source_path
    headers, body = [], []
    for line in source.splitlines():
        if line.lstrip().startswith("#") or line.lstrip().startswith("using namespace std;"):
            headers.append(line)
        else:
            body.append(line)
    if any(token in "\n".join(body) for token in ("cout", "cin", "cerr", "endl")) and not any(
        "#include <iostream>" in header for header in headers
    ):
        headers.insert(0, "#include <iostream>")
    if any(token in "\n".join(body) for token in ("cout", "cin", "cerr", "endl")) and not any(
        "using namespace std;" in header for header in headers
    ) and "std::" not in "\n".join(body):
        headers.append("using namespace std;")
    with open(source_path, "w", encoding="utf-8") as destination:
        destination.write("\n".join(headers) + "\nint main() {\n" + "\n".join(body) + "\n    return 0;\n}\n")
    return source_path


def execute(language, root, written, stdin):
    entry = main_source(language, written)
    executable = os.path.join(root, "program")
    if language == "python":
        command = ["python3", "-B", entry]
        phase = "run"
    elif language == "js":
        command = ["node", entry]
        phase = "run"
    elif language == "cpp":
        main_path = wrap_cpp_snippet(entry, root)
        sources = [path for path in written if path.endswith((".cpp", ".cc", ".cxx"))]
        if main_path not in sources:
            sources.append(main_path)
        compile_result = run_command(
            ["g++", "-std=c++20", "-O1", "-pipe", "-o", executable, *sources],
            root, b"", COMPILE_TIMEOUT_SECONDS, "compile",
        )
        if compile_result["exitCode"] != 0:
            return compile_result
        command = [executable]
        phase = "run"
    else:
        helper = os.path.join(root, "helper.rs")
        if os.path.isfile(helper):
            with open(entry, encoding="utf-8") as source_file:
                source = source_file.read()
            if "mod helper;" not in source:
                with open(entry, "w", encoding="utf-8") as source_file:
                    source_file.write('#[path = "helper.rs"]\nmod helper;\n' + source)
        compile_result = run_command(
            ["rustc", "--edition=2021", entry, "-o", executable],
            root, b"", COMPILE_TIMEOUT_SECONDS, "compile",
        )
        if compile_result["exitCode"] != 0:
            return compile_result
        command = [executable]
        phase = "run"
    return run_command(command, root, stdin, RUN_TIMEOUT_SECONDS, phase)


def emit(result):
    sys.stdout.write(json.dumps(result, ensure_ascii=False))


def main():
    started = time.monotonic()
    root = None
    try:
        language, files, stdin = validate_request(read_request())
        root, written = write_project(files)
        result = execute(language, root, written, stdin)
    except RequestError as error:
        result = {"stdout": "", "stderr": str(error), "exitCode": 2, "phase": "validation"}
    except Exception as error:
        result = {"stdout": "", "stderr": f"Runner error: {error}", "exitCode": 125, "phase": "runner"}
    finally:
        if root is not None:
            try:
                shutil.rmtree(root)
            except FileNotFoundError:
                pass
    result.setdefault("durationMs", round((time.monotonic() - started) * 1000))
    result.setdefault("timedOut", False)
    result.setdefault("outputTruncated", False)
    emit(result)


if __name__ == "__main__":
    main()
