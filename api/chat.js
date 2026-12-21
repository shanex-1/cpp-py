const MAX_MESSAGES = 10;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_TOTAL_LENGTH = 12000;

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed." });
  }

  const { AI_API_URL, AI_API_KEY, AI_MODEL } = process.env;
  if (!AI_API_URL || !AI_API_KEY || !AI_MODEL) {
    return res.status(503).json({ error: "AI service is not configured on the server." });
  }

  let endpoint;
  try {
    endpoint = new URL(AI_API_URL);
  } catch {
    return res.status(500).json({ error: "AI service URL is invalid." });
  }
  if (
    (endpoint.protocol !== "https:" &&
      !(endpoint.protocol === "http:" && ["localhost", "127.0.0.1"].includes(endpoint.hostname))) ||
    endpoint.username ||
    endpoint.password
  ) {
    return res.status(500).json({ error: "AI service URL must use HTTPS." });
  }

  const body = typeof req.body === "string" ? parseBody(req.body) : req.body;
  const messages = body?.messages;
  if (
    !Array.isArray(messages) ||
    messages.length < 1 ||
    messages.length > MAX_MESSAGES ||
    messages[messages.length - 1]?.role !== "user" ||
    messages.some(
      (message) =>
        !message ||
        !["user", "assistant"].includes(message.role) ||
        typeof message.content !== "string" ||
        !message.content.trim() ||
        message.content.length > MAX_MESSAGE_LENGTH
    ) ||
    messages.reduce((total, message) => total + (message?.content?.length || 0), 0) > MAX_TOTAL_LENGTH
  ) {
    return res.status(400).json({ error: "Invalid chat messages." });
  }

  try {
    const upstream = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: `Bearer ${AI_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: AI_MODEL,
        messages: [
          {
            role: "system",
            content:
              "You are a helpful, accurate assistant. Answer questions on any topic in the user's language. Be clear about uncertainty and do not claim to have executed code."
          },
          ...messages
        ],
        max_tokens: 1200
      })
    });

    if (!upstream.ok) {
      console.error("AI provider returned HTTP", upstream.status);
      return res.status(502).json({ error: "AI provider request failed. Check the server configuration." });
    }

    const result = await upstream.json();
    const reply = result?.choices?.[0]?.message?.content;
    if (typeof reply !== "string" || !reply.trim()) {
      console.error("AI provider returned an invalid response.");
      return res.status(502).json({ error: "AI provider returned an invalid response." });
    }

    return res.status(200).json({ reply: reply.trim() });
  } catch (error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return res.status(504).json({ error: "AI provider request timed out." });
    }
    console.error("AI provider request could not be completed.");
    return res.status(502).json({ error: "Could not connect to the AI provider." });
  }
};

function parseBody(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
