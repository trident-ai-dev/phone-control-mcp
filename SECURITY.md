# Security policy

Do not report vulnerabilities in public issues. Please use GitHub's private vulnerability reporting feature when enabled, or contact the repository maintainers privately. Include affected version, Android version, reproduction steps and impact. Do not attach real credentials, screenshots with personal data or ADB pairing keys.

## User safety

This software can inspect screen contents and perform user-interface actions after Android Accessibility permission is enabled. Keep the bridge bound to loopback, protect local token/signing files, and review every permission prompt. The optional OpenAI ChatGPT vision tool sends screenshots to OpenAI when phone_visual_understanding is explicitly invoked.

## Secret handling

Never commit API keys, PEM files, keystores, signing passphrases, ADB private keys, `.env` files, device identifiers, logs or raw screenshots. Rotate any secret that has been committed or shared accidentally.
