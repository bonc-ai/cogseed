/** Response selection only: callers must resolve current actor-visible schemas first.
 * No discovery, permissions or schema state is retained here. */
export interface ConnectorSchemaSelection {
  connectorId: string;
  names: ReadonlySet<string>;
}

interface DiscoveryResult {
  content: string;
  isError?: true;
}

export function parseConnectorSchemaSelection(input: Record<string, unknown>): {
  selection?: ConnectorSchemaSelection;
  error?: DiscoveryResult;
} {
  if (input.tool_names === undefined) return {};
  const connectorId = typeof input.connector_id === 'string' ? input.connector_id.trim() : '';
  const names = input.tool_names;
  if (!connectorId || !Array.isArray(names) || !names.length
    || names.some(name => typeof name !== 'string' || !name.trim())) {
    return { error: { content: '[E_RUNTIME_CONNECTOR_INPUT] tool_names requires an explicit non-empty connector_id and a non-empty array of non-empty action names', isError: true } };
  }
  return { selection: { connectorId, names: new Set((names as string[]).map(name => name.trim())) } };
}

export function connectorSchemaUnavailable(): DiscoveryResult {
  return { content: '[E_RUNTIME_CONNECTOR_SCOPE] One or more selected actions are currently unavailable; no schemas returned', isError: true };
}

export function connectorSchemaResult<T extends { connector_id: string; tool_name: string }>(
  schemas: readonly T[], selection?: ConnectorSchemaSelection,
): DiscoveryResult {
  if (!selection) return { content: JSON.stringify(schemas) };
  const available = schemas.filter(schema => schema.connector_id === selection.connectorId);
  const names = new Set(available.map(schema => schema.tool_name));
  // Validate the whole selection before serializing any schema or reaching a result cap/spill.
  if ([...selection.names].some(name => !names.has(name))) return connectorSchemaUnavailable();
  return { content: JSON.stringify(available.filter(schema => selection.names.has(schema.tool_name))) };
}
