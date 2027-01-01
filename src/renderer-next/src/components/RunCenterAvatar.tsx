import { Avatar, brandAvatar, useAvatarCatalog } from './Avatar';
import { Glyph } from './Icon';

const cliLogos = import.meta.glob<string>('../../../resources/avatars/external-original/*.webp', {
  eager: true,
  query: '?url',
  import: 'default',
});

function cliLogoUrl(cli?: string): string | undefined {
  if (!cli) return undefined;
  const key = cli.trim().toLowerCase();
  return cliLogos[`../../../resources/avatars/external-original/${key}.webp`];
}

export type AgentIdentity = {
  agent_id: string;
  name: string;
  icon?: string;
  color?: string;
  runtime?: unknown;
};

export function ExecutorBadgeAvatar({ cli, name, size = 36 }: {
  cli?: string;
  name: string;
  size?: number;
}) {
  const logo = cliLogoUrl(cli) || cliLogoUrl(name);
  if (logo) {
    return (
      <span className="rc-avatar-frame rc-avatar-frame--brand" style={{ width: size, height: size }} aria-hidden="true">
        <img src={logo} width={size} height={size} alt="" draggable={false} />
      </span>
    );
  }
  const initial = (name.trim()[0] || 'C').toUpperCase();
  return (
    <span className="rc-avatar-frame rc-avatar-frame--mono" style={{ width: size, height: size }} aria-hidden="true">
      <span>{initial}</span>
    </span>
  );
}

export function TaskActorAvatar({
  agentId,
  runtimeKind,
  agentMap,
  size = 32,
  tone,
}: {
  agentId?: string;
  runtimeKind?: string;
  agentMap: ReadonlyMap<string, AgentIdentity>;
  size?: number;
  tone?: 'running' | 'attention' | 'failed' | 'completed' | 'pending';
}) {
  const catalogLoaded = useAvatarCatalog();
  const identity = agentId ? agentMap.get(agentId) : undefined;
  const cliHint = runtimeKind?.replace(/^(?:cli|p3394-gateway):/i, '');
  const externalLogo = cliLogoUrl(cliHint) || cliLogoUrl(agentId);

  let inner: React.ReactNode;
  if (identity) {
    inner = <Avatar identity={identity} size={size} catalogLoaded={catalogLoaded} />;
  } else if (externalLogo) {
    inner = (
      <span className="rc-avatar-frame rc-avatar-frame--brand" style={{ width: size, height: size }}>
        <img src={externalLogo} width={size} height={size} alt="" draggable={false} />
      </span>
    );
  } else if (!agentId || agentId === 'commander') {
    inner = (
      <span className="rc-avatar-frame rc-avatar-frame--brand" style={{ width: size, height: size }}>
        <img src={brandAvatar} width={size} height={size} alt="" draggable={false} />
      </span>
    );
  } else {
    inner = (
      <span className="rc-avatar-frame rc-avatar-frame--mono" style={{ width: size, height: size }}>
        <Glyph name="cpu" className="ui-icon" />
      </span>
    );
  }

  return (
    <span className="rc-actor-avatar" style={{ width: size, height: size }} aria-hidden="true">
      {inner}
      {tone && (
        <span className="rc-avatar-status" data-tone={tone}>
          {tone === 'completed' && <Glyph name="check" className="ui-icon rc-avatar-check" />}
        </span>
      )}
    </span>
  );
}
