export type Translate = (zh: string, en?: string) => string;

export const choices = {
  theme: ["system", "light", "dark"],
  fontSize: ["small", "standard", "large"],
  language: ["zh-CN", "en"],
} as const;
