import { useLayoutEffect, useState } from 'react';

import { SharedTabs } from './SharedPageParts';

interface Tab<T extends string> {
  value: T;
  label: string;
  count?: number | string;
  attrs: Record<string, string>;
}

export function NavigationTabs<T extends string>({ label, value, items, onChange, orientation = 'auto' }: {
  label: string;
  value: T;
  items: Tab<T>[];
  onChange: (value: T) => void;
  orientation?: 'auto' | 'horizontal' | 'vertical';
}) {
  const [autoVertical, setAutoVertical] = useState(() => matchMedia('(min-width: 901px)').matches);
  useLayoutEffect(() => {
    if (orientation !== 'auto') return;
    const query = matchMedia('(min-width: 901px)');
    const sync = () => setAutoVertical(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [orientation]);
  const vertical = orientation === 'vertical' ? true : orientation === 'horizontal' ? false : autoVertical;

  return <SharedTabs hostClassName="module-subnav" className="module-tabs" vertical={vertical}
    label={label} value={value} items={items} onChange={onChange} />;
}
