import type { OntologyRecord } from './model';

/** Fields a management edit may patch directly; facts use change/correct. */
export const ONTOLOGY_EDIT_FIELDS: Record<OntologyRecord['kind'], string[]> = {
  module: ['name', 'description', 'scope', 'access', 'scopeNote', 'summaryPoints'],
  definition: ['name', 'description', 'subjectTypes', 'objectTypes', 'valueType', 'cardinality', 'cardinalityAnchor'],
  entity: ['name', 'description', 'aliases'],
  assertion: ['object', 'subjectId', 'certainty'],
  rule: ['name', 'requirement', 'condition', 'effect', 'strength', 'exception'],
  reference: ['versionPolicy', 'targetVersion'],
};
