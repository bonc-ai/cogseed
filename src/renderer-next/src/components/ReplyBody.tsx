import { createElement, Fragment, type ReactNode } from 'react';
import { renderMarkdown } from './markdown';

type TextRenderer = (value: string) => ReactNode;

// Only project inline typography. Never mount model HTML, external resources,
// links, dashboard directives or attributes in the privileged conversation.
function inline(value: string, renderText: TextRenderer): ReactNode {
  if (!/[`*]|~~/.test(value) || /\x00/.test(value)) return renderText(value);
  const template = document.createElement('template');
  template.innerHTML = renderMarkdown(value, 'reply');
  const project = (node: Node, index: number): ReactNode => {
    if (node.nodeType === Node.TEXT_NODE) return renderText(node.textContent ?? '');
    const tag = node.nodeName.toLowerCase();
    if (tag === 'code') return <code key={index}>{node.textContent}</code>;
    const children = Array.from(node.childNodes, project);
    return ['strong', 'em', 'del'].includes(tag) ? createElement(tag, { key: index }, children)
      : <Fragment key={index}>{children}</Fragment>;
  };
  return Array.from(template.content.childNodes, project);
}

export function CodeText({ value }: { value: string }) {
  const tokens = value.length > 32000 ? [value] : value.split(/(\b(?:const|let|var|return|if|else|while|import|export|from|function|def|class|async|await|true|false|null)\b)/g);
  return <code>{tokens.map((part, i) => i % 2 ? <b key={i}>{part}</b> : part)}</code>;
}

export function ReplyBody({ value, renderText }: { value: string; renderText: TextRenderer }) {
  if (!/[`*]|~~/.test(value)) return <span>{renderText(value)}</span>;
  return <span>{value.split('\n').map((line, index) =>
    <Fragment key={index}>{index > 0 && '\n'}{inline(line, renderText)}</Fragment>)}</span>;
}
