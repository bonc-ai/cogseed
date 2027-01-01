import { publicUrl } from './browser-manager';

// An explicit user request with a public site. A URL in a quote, attachment,
// model output or ordinary research question does not switch executors.
export function requestsBrowserTask(text: string): boolean {
  const match = /^(?:请)?(?:用浏览器打开|使用浏览器打开|open in browser|ブラウザで開く|abrir no navegador)\s*[:：]?\s*(https?:\/\/[^\s，。！？]+)/iu.exec(text.trim());
  return !!match && publicUrl(match[1]) !== null;
}
