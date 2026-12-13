// Node 24 and the bundled Chromium expose the ES2025 operation. TypeScript
// 5.9's standard libraries stop at ES2024.
interface RegExpConstructor {
  escape(text: string): string
}
