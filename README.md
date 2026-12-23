# cpp-py isolated code runner

This project runs Python, C++, Rust, and JavaScript in short-lived Docker
containers on a host you control. The site and its API are served together;
GitHub Pages alone cannot run the execution backend.

## Start locally

Requirements: Docker Engine with Compose, and OpenSSL.

```sh
printf 'RUNNER_API_KEY=%s\nDOCKER_GID=%s\nRUNNER_ALLOWED_ORIGIN=https://shanex-1.github.io\n' \
  "$(openssl rand -hex 32)" \
  "$(stat -c '%g' /var/run/docker.sock)" > .env
cat .env
docker compose up --build -d
```

The generated key is used in the site's **Runner key** field. If the frontend
is hosted on another origin, set `RUNNER_ALLOWED_ORIGIN` in `.env` to that exact
origin (for example `https://shanex-1.github.io`) so browser requests are
allowed. In the frontend, set **Runner server URL** to the backend's HTTPS
address. `DOCKER_GID`
grants the non-root app process access to the Docker socket group. The app
listens on `127.0.0.1:8787` by default, so it is only reachable from the host
until you deliberately configure a TLS reverse proxy. `.env` is git-ignored;
never commit or publish it.

Stop the service with `docker compose down`. Rebuild images after changing the
runner or server with `docker compose up --build -d`.

## Execution model

- The API accepts only Python, C++, Rust, and JavaScript, with up to 16 project
  files and 512 KB total source.
- Each run creates a fresh container with no network, a read-only root
  filesystem, a non-root identity, no Linux capabilities, a 512 MB memory cap,
  one CPU, a process limit, a 128 MB temporary filesystem, and compile/run
  timeouts.
- Python standard library, C++ standard library, Rust standard library, and
  Node.js built-ins are available. The runner does not install dependencies or
  permit network access during execution.
- The API requires a random bearer key, limits request sizes, output, execution
  concurrency, and per-client request rates.

This is intended for a dedicated host. The API container needs access to the
Docker socket to start isolated jobs; Docker socket access is effectively
administrative access to that host. Do not run this service on a shared
production host or expose it directly to the internet. Put it behind HTTPS and
an access-controlled reverse proxy, keep Docker and the host patched, and
provide an execution host separate from sensitive workloads. Container
isolation reduces risk but is not a VM-level security boundary.
