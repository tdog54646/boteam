// Only explicitly constructed diagnostics may reach the renderer. SDK errors
// can contain an entire HTTP request, including tokens embedded in its URL.
export class ChannelError extends Error { declare slackCode?: string }
export class PairingExpired extends ChannelError {}
export class PairingRestart extends ChannelError {}
