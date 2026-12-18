import { renderToStaticMarkup } from 'react-dom/server';
import type { ComponentProps } from 'react';
import { Button } from './SharedFormControls';
import { Glyph } from './Icon';

// Only for static document fragments and the geometry engine. Interactive
// React pages render Button directly. Actions stay with the owning surface.
export function documentButton(props: Omit<ComponentProps<typeof Button>, 'onClick' | 'buttonRef'>) {
  return renderToStaticMarkup(<Button {...props} />);
}

export function documentIcon(name: string, className: string) {
  return renderToStaticMarkup(<Glyph name={name} className={className} />);
}
