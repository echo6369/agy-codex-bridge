import path from "node:path";
// Called only with trusted global configuration, never repository settings.
export function threadProvider(settings, config = {}) {
    if (!settings.apiBaseUrl)
        return Object.keys(config).length ? { config } : {};
    const url = new URL(settings.apiBaseUrl);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
        url.username || url.password || url.search || url.hash)
        throw new Error("自定义 API 地址无效。");
    const cipher = settings.apiCredential;
    if (process.platform !== "win32" || !cipher || !/^[A-Za-z0-9+/]+=*$/.test(cipher)) {
        throw new Error("请重新保存自定义 API 凭据。");
    }
    const expected = Buffer.from(settings.apiBaseUrl, "utf8").toString("base64");
    // DPAPI binds the credential to the Windows user. Its encrypted payload also binds it to this URL.
    const script = [
        "$ErrorActionPreference='Stop'",
        "Add-Type -AssemblyName System.Security",
        `$bytes=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String('${cipher}'),$null,'CurrentUser')`,
        "$connection=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($bytes))",
        `if ($connection[0] -cne [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${expected}'))) {exit 1}`,
        "[Console]::Write($connection[1])",
    ].join("\n");
    return {
        modelProvider: "codex_bridge_custom",
        config: {
            ...config,
            "model_providers.codex_bridge_custom": {
                name: "CodexBridgeCustom", base_url: settings.apiBaseUrl, wire_api: "responses", supports_websockets: false,
                auth: {
                    command: path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
                    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
                },
            },
        },
    };
}
