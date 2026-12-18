declare module '*/vendor/qrcode-generator/qrcode.js' {
  export default function qrcode(version: number, level: 'M'): {
    addData(text: string): void;
    make(): void;
    createDataURL(cellSize: number): string;
  };
}
