# Vision providers

PCM supports ChatGPT/Codex OAuth and API-key providers. API configuration is selected in Trident's **Configure vision model** flow and stored by the PCM goal daemon.

## Gemini and OpenAI-compatible API providers

Choose Google Gemini or an OpenAI-compatible provider, paste its API key and fetch its model catalogue. Gemini uses Google's model catalogue and OpenAI-compatible Chat Completions endpoint. Other providers can supply a custom OpenAI-compatible base URL; the model and key are used for streaming goal planning, verification, and screen interpretation.

Gemini models whose catalogue advertises `bidiGenerateContent` can select **Gemini Live realtime** after model selection. That mode uses the Gemini Live bidirectional WebSocket protocol and sends each current prompt/screenshot as a turn. It requires Node.js 21 or newer for built-in WebSocket support. Other selected models use standard streaming Chat Completions. A provider catalogue may not reliably declare image capability for every model; confirm model capabilities with the provider.

## ChatGPT/Codex OAuth provider

The lightweight Codex-compatible OAuth client is implemented directly in Node.js. It signs in with the user's ChatGPT account through the Codex OAuth flow and sends text and screenshot requests to the Codex Responses backend. It does not install Codex CLI, a Python runtime, an SDK, or a local model.

The MCP remains a phone-control tool server: the MCP host/assistant owns task planning and selects phone actions. The optional `phone_visual_understanding` tool uses the selected provider to interpret a screenshot or Accessibility hierarchy.

## Connect the ChatGPT account

1. Start or restart the MCP server after updating it.
2. Call `phone_chatgpt_connect` from the MCP host.
3. Complete the Codex sign-in in Chrome and approve the requested account permissions.
4. Return to the MCP host and call `phone_chatgpt_status`; confirm `codexEnabled: true`.
5. Call `phone_chatgpt_models` to retrieve the visible model catalogue.
6. Call `phone_visual_understanding` to verify screenshot analysis.

The OAuth request uses PKCE and the Codex client registration. It listens on the registered local callback `http://localhost:1455/auth/callback`, with port `1457` as the fallback if 1455 is already occupied. No separate OpenAI Platform API key is required.

## Model selection

Models are retrieved from the signed-in account through:

- `GET https://chatgpt.com/backend-api/codex/models?client_version=<Codex version>`
- `POST https://chatgpt.com/backend-api/codex/responses`

Only models marked visible in the account catalogue are exposed. Phone Control MCP is explicitly pinned to `gpt-6-luna`. GPT-5.6-Luna may appear in the available-model catalogue, but the inference client rejects attempts to select it. If GPT-6-Luna is unavailable, it returns an explicit error instead of falling back to another model.

The provider advertises Codex client compatibility version `0.179.0` by default because the account model catalogue may require a minimum client version for newer models. To override it, set `PHONE_CONTROL_CODEX_VERSION`. This is a protocol-version setting; it does not download or install Codex CLI.

Restart the MCP server after changing model or version settings. The model catalogue's visibility does not guarantee that every model is currently enabled for inference; the backend's actual response is authoritative. PCM does not silently switch to another model after an inference error.

## What the provider sends

- Screenshot interpretation sends one JPEG preview as `input_image` plus the screen-analysis prompt as `input_text`.
- Accessibility-only interpretation sends the selected hierarchy as text and does not send screenshot pixels.
- Requests use the Codex Responses endpoint, streaming enabled, JSON-object output, low reasoning, a bounded output token budget and `store: false`.
- The fast screenshot profile requests JSON-object output from Codex with low reasoning and a 256-token ceiling. A lower 96-token cap produced incomplete responses in live device tests. OAuth credentials and the account model catalogue are cached in memory, and the model catalogue is warmed at startup (and after a connected status check), so routine screenshots avoid model discovery and repeated credential-file reads.
- The MCP parses the streamed response into its existing JSON screen-understanding result, including mapped control bounds and timing.
- Screenshot buffers remain in memory and are erased after the explicit vision call.

## Troubleshooting

- **`CODEX_SIGN_IN_REQUIRED`:** call `phone_chatgpt_connect` and complete the browser flow.
- **`CODEX_USAGE_DISABLED`:** the OAuth callback did not return the Codex connector scopes required by this client; retry the Codex sign-in.
- **OAuth callback does not arrive:** check that Chrome and Termux are on the same Android device and that the loopback callback port is available.
- **`CHATGPT_TOKEN_REFRESH_FAILED`:** reconnect with `phone_chatgpt_connect`.
- **Model rejects image input:** choose a model whose catalogue metadata includes image input.
- **`429`:** the account has reached its current usage limit. The MCP reports the error and does not silently switch models.

OAuth tokens are stored locally by the MCP. The token values are never returned by `phone_chatgpt_status` or `phone_vision_status`.
