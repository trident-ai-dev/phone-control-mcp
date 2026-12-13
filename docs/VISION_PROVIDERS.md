# Configuring a vision provider

Phone Control MCP separates Android control from screen interpretation. `phone_visual_understanding` sends an in-memory screenshot to the provider selected by the phone owner. The default is NVIDIA NIM, but no provider is mandatory.

## Compatibility contract

The endpoint must support an OpenAI-compatible `POST /v1/chat/completions` request with:

- `model` set to the chosen model identifier.
- `messages` containing text and an `image_url` data URL (base64 JPEG).
- `stream=true` for server-sent event responses, or `stream=false` for a normal JSON response.
- A response containing `choices[0].message.content` as text (or an array of text parts).

Some vendors offer vision but use a different request/response schema. Those endpoints are not directly compatible unless accessed through an OpenAI-compatible gateway or adapter. This MCP does not silently translate proprietary vendor APIs.

## Environment settings

Set these in the MCP host's protected environment/secret store. Restart the MCP process after changing them.

| Variable | Meaning | Default |
|---|---|---|
| `PHONE_CONTROL_VISION_PROVIDER` | Display name for the selected provider | `NVIDIA NIM` |
| `PHONE_CONTROL_VISION_API_URL` | Full chat-completions endpoint URL | NVIDIA NIM endpoint |
| `PHONE_CONTROL_VISION_MODEL` | Provider's vision-capable model ID | `nvidia/nemotron-3.5-super-vl-120b-a12b` |
| `PHONE_CONTROL_VISION_API_KEY` | User's API key | unset |
| `PHONE_CONTROL_VISION_AUTH_HEADER` | Header containing the key | `authorization` |
| `PHONE_CONTROL_VISION_AUTH_SCHEME` | Prefix before the key, usually `Bearer` | `Bearer` |
| `PHONE_CONTROL_VISION_AUTH_MODE` | `required` or `none` | `required` |
| `PHONE_CONTROL_VISION_STREAM` | `true` or `false` | `true` |
| `PHONE_CONTROL_VISION_TIMEOUT_MS` | Request deadline, 1,000–300,000 ms | `90000` |
| `PHONE_CONTROL_VISION_EXTRA_HEADERS_JSON` | Optional JSON object of extra headers | `{}` |
| `PHONE_CONTROL_VISION_EXTRA_BODY_JSON` | Optional JSON object of model/provider options | `{}` |
| `PHONE_CONTROL_VISION_SECRET_FILES` | Optional path-delimited list of JSON secret files | unset |

Secret files may contain one of `api_key`, `apiKey`, or `key`. The legacy `nvidia-nim` field remains accepted. Credentials are never included in `phone_vision_status` output. The legacy `NVIDIA_API_KEY` environment variable is used only when the default NVIDIA endpoint is selected.

The extra body object can add fields such as `temperature`, `max_tokens`, `top_p`, `response_format`, or provider-specific fields. The MCP always controls `model`, `messages`, and `stream` so that the selected model receives the intended screenshot and task.

## Examples

### NVIDIA NIM (default)

```text
PHONE_CONTROL_VISION_PROVIDER=NVIDIA NIM
PHONE_CONTROL_VISION_API_URL=https://integrate.api.nvidia.com/v1/chat/completions
PHONE_CONTROL_VISION_MODEL=nvidia/nemotron-3.5-super-vl-120b-a12b
PHONE_CONTROL_VISION_API_KEY=your-nvidia-key
PHONE_CONTROL_VISION_AUTH_HEADER=authorization
PHONE_CONTROL_VISION_AUTH_SCHEME=Bearer
```

### Another hosted OpenAI-compatible provider

```text
PHONE_CONTROL_VISION_PROVIDER=My vision provider
PHONE_CONTROL_VISION_API_URL=https://api.provider.example/v1/chat/completions
PHONE_CONTROL_VISION_MODEL=provider-vision-model-id
PHONE_CONTROL_VISION_API_KEY=your-provider-key
PHONE_CONTROL_VISION_AUTH_HEADER=authorization
PHONE_CONTROL_VISION_AUTH_SCHEME=Bearer
PHONE_CONTROL_VISION_STREAM=false
```

Replace the example host and model with values from the provider's own API documentation. Many providers also offer gateways such as OpenRouter or LiteLLM; use the chat-completions endpoint and model identifier supplied by that gateway.

### Provider using an `x-api-key` header

```text
PHONE_CONTROL_VISION_API_URL=https://api.provider.example/v1/chat/completions
PHONE_CONTROL_VISION_MODEL=provider-vision-model-id
PHONE_CONTROL_VISION_API_KEY=your-provider-key
PHONE_CONTROL_VISION_AUTH_HEADER=x-api-key
PHONE_CONTROL_VISION_AUTH_SCHEME=
```

### Local server with no API key

```text
PHONE_CONTROL_VISION_PROVIDER=Local vision server
PHONE_CONTROL_VISION_API_URL=http://127.0.0.1:11434/v1/chat/completions
PHONE_CONTROL_VISION_MODEL=your-local-vision-model
PHONE_CONTROL_VISION_AUTH_MODE=none
PHONE_CONTROL_VISION_STREAM=false
```

The local service must be reachable from the Termux process. Do not expose an unauthenticated model server to the public Internet. On Android, `127.0.0.1` means the Android device itself; use the actual reachable address if the model server runs elsewhere.

## Verify configuration

After restarting the MCP server, call `phone_vision_status`. It reports the provider, model, endpoint, authentication mode and whether credentials are configured. It never shows API-key values. Then test `phone_visual_understanding` on a non-sensitive screen. This call sends screenshot pixels to the selected provider; do not use it on private screens unless that disclosure is acceptable.

## Troubleshooting

- **401/403:** check the API key, key header and auth scheme.
- **404:** check the full URL, including `/v1/chat/completions` where required.
- **400/422:** check whether the provider supports image data URLs and any required request options; try `PHONE_CONTROL_VISION_STREAM=false` if it does not stream.
- **429:** provider quota or rate limit; the MCP does not automatically switch models.
- **Unsupported model:** select a vision-capable model accepted by that endpoint.
- **No-key local endpoint:** set `PHONE_CONTROL_VISION_AUTH_MODE=none` only for a trusted service you control.

The default provider can always be restored by unsetting the `PHONE_CONTROL_VISION_*` overrides and using `NVIDIA_API_KEY`.
