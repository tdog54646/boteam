import "react";

declare module "react" {
  interface CSSProperties {
    [customProperty: `--${string}`]: string | number | undefined;
  }
  interface ButtonHTMLAttributes<T> {
    interestfor?: string;
  }
}

declare global {
  interface Uint8ArrayConstructor {
    fromBase64(value: string): Uint8Array<ArrayBuffer>;
  }
}
