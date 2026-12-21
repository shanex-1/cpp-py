
# cpp-py

Static programming-language learning page with a local, illustrative runner for Python, C++, Rust, and JavaScript.

## Deploying the AI chat

The chat uses the Vercel serverless function at `/api/chat` and an OpenAI-compatible Chat Completions endpoint. Configure these environment variables in the Vercel project settings; never put the API key in `index.html` or commit it:

- `AI_API_URL`: HTTPS URL for the provider's chat-completions endpoint
- `AI_API_KEY`: provider API key
- `AI_MODEL`: model identifier supported by that endpoint

Redeploy after setting the variables. Without this backend configuration, AI requests return a visible setup error. Chat messages are sent to the configured provider; do not enter sensitive information.

The code runner is a limited browser-side teaching simulator, not a compiler or operating-system terminal. It accepts snippets for the four supported languages and does not run shell commands.
