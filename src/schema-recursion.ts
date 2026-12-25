/**
 * Which schemas of a document contain themselves, directly or through others.
 *
 * A tool's schema is a tree: conversion describes such a schema once, and has
 * `{}`, any value, where it comes again on the way down.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { isReferenceObject } from './types';
import type { Place } from './schema-resources';

/** A schema, and the schemas it holds or refers to: of a reference, first the one it refers to */
export interface SchemaNode {
  readonly place: Place;
  readonly leads: readonly Place[];
}

/** A schema that contains itself, and a place where it comes again */
export interface RecursiveSchema {
  readonly place: Place;
  again(): Place;
}

/** What the walk knows of a schema */
interface Visit {
  readonly schema: object;
  readonly node: SchemaNode;
  readonly index: number;
  /** The lowest `index` of the open schemas it leads to */
  low: number;
  next: number;
  /** On the way from the start of the walk to the schema being read */
  onPath: boolean;
  /** The schemas of its circles, once all of them are read: one number for all that lead to each other */
  circle?: number;
}

/**
 * The schemas a tool describes once and then has `{}` for: of each circle,
 * those a tool enters it by (one of `starts`, or a schema something outside
 * the circle leads to) and those the walk came back to, so that no circle is
 * left out. In the order of `schemas`, which holds every schema that leads to
 * another. For a reference in a circle, the schema it refers to is the one.
 *
 * Tarjan's strongly connected components, with its own stack: one step for
 * each schema and each lead.
 */
export function recursiveSchemas(
  schemas: ReadonlyMap<object, SchemaNode>,
  starts: ReadonlySet<unknown>,
): RecursiveSchema[] {
  const visits = new Map<object, Visit>();
  const cut = new Set<unknown>();
  const open: Visit[] = [];
  const path: Visit[] = [];
  const enter = (schema: object, node: SchemaNode): void => {
    const visit: Visit = { schema, node, index: visits.size, low: visits.size, next: 0, onPath: true };
    visits.set(schema, visit);
    open.push(visit);
    path.push(visit);
  };
  for (const [start, node] of schemas) {
    if (!visits.has(start)) enter(start, node);
    while (path.length > 0) {
      const visit = path[path.length - 1];
      if (visit.next < visit.node.leads.length) {
        const schema = visit.node.leads[visit.next++].value as object;
        const known = visits.get(schema);
        const inner = schemas.get(schema);
        if (known === undefined) {
          // One that leads nowhere is in no circle
          if (inner !== undefined) enter(schema, inner);
        } else if (known.circle === undefined) {
          visit.low = Math.min(visit.low, known.index);
          if (known.onPath) cut.add(schema);
        }
        continue;
      }
      path.pop();
      visit.onPath = false;
      const parent = path[path.length - 1];
      if (parent) parent.low = Math.min(parent.low, visit.low);
      // From the end, where they are: a chain is as long as the document has schemas
      if (visit.low === visit.index) {
        for (const member of open.splice(open.lastIndexOf(visit))) member.circle = visit.index;
      }
    }
  }

  // Of each schema in a circle, one lead of the circle to it
  const again = new Map<object, { lead: Place; from: object }>();
  for (const { node, schema: from, circle } of visits.values()) {
    for (const lead of node.leads) {
      const inner = visits.get(lead.value as object);
      if (inner === undefined) continue;
      if (inner.circle !== circle) cut.add(inner.schema);
      else if (!again.has(inner.schema)) again.set(inner.schema, { lead, from });
    }
  }
  const found = new Set<object>();
  const behind = new Map<object, object>();
  for (const schema of schemas.keys()) {
    if (again.has(schema) && (cut.has(schema) || starts.has(schema))) found.add(schemaBehind(schema, visits, behind));
  }
  return [...found].map((schema) => ({
    place: (schemas.get(schema) as SchemaNode).place,
    again: () => {
      let { lead, from } = again.get(schema) as { lead: Place; from: object };
      // Where the first of the references to it stands
      const passed = new Set<object>();
      while (isReferenceObject(from) && !passed.has(from)) {
        passed.add(from);
        ({ lead, from } = again.get(from) as { lead: Place; from: object });
      }
      return lead;
    },
  }));
}

/**
 * What `schema` refers to in its circle, through all references; itself when
 * it is no reference, or one that only leads back to itself. `behind` holds
 * the answers so far.
 */
function schemaBehind(schema: object, visits: ReadonlyMap<object, Visit>, behind: Map<object, object>): object {
  const passed = new Set<object>();
  let end = schema;
  while (isReferenceObject(end) && !behind.has(end) && !passed.has(end)) {
    const { node, circle } = visits.get(end) as Visit;
    const target = visits.get(node.leads[0].value as object);
    if (target?.circle !== circle) break;
    passed.add(end);
    end = (target as Visit).schema;
  }
  const found = behind.get(end) ?? end;
  for (const reference of passed) behind.set(reference, found);
  return found;
}
