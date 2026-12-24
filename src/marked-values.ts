import { isSpecObject, setOwnProperty } from 'openapi-spec';
import { chargeBudget, type CopyBudget } from './json-copy';

/** The keyword that marks a property a request does not send, or a response does not have */
export type MarkKeyword = 'readOnly' | 'writeOnly';

type Schema = Record<string, unknown>;

/** What a schema says of one member of a value: the schema of that member, and whether it is marked */
interface Member {
  readonly marked: boolean;
  readonly schema?: Schema;
}

/** What a schema says of the members of a value */
interface Members {
  readonly named: ReadonlyMap<string, Member>;
  /** Of each name that is not in `named` */
  readonly other?: Member;
  /** Of the items of a list */
  readonly items?: Member;
}

/** Steps allowed for each node a tool's schema may have (`maxSchemaNodes`): a schema is read for its members too */
const STEPS_PER_NODE = 4;

/** Steps allowed without a node limit, or with a very high one: well under a second */
const MAX_STEPS = 1_000_000;

/** Unions of unions read, as each level is a call: no schema that people write comes near */
const MAX_NESTED_UNIONS = 500;

/** How several schemas say something of one value: all of them, or (`oneOf` too) one of them */
type Composition = 'allOf' | 'anyOf';

/** The keywords, `properties` apart, whose schemas say something of the members of a value */
const SCHEMA_KEYWORDS = ['additionalProperties', 'items', 'prefixItems', 'allOf', 'anyOf', 'oneOf'] as const;

const NO_VARIANTS: ReadonlySet<Schema> = new Set();

/**
 * The results of the library's own classes that lost examples because the
 * steps ran out. Kept beside them, as their types are public.
 */
const lostExamples = new WeakSet<object>();

/** Says that `result` shows fewer examples than the document gives it: the generator reports it */
export function recordLostExamples(result: object): void {
  lostExamples.add(result);
}

export function hasLostExamples(result: object): boolean {
  return lostExamples.has(result);
}

/** Ends a walk that took more steps than it may */
class StepsExhausted extends Error {}

/** An object or array (a JSON container) */
function isObject(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

/**
 * Takes the values of marked properties out of examples.
 *
 * An example and its schema can both reach one node along many paths, or
 * contain themselves (a dereferenced document). Following every path takes
 * exponential time, so each pair of a value and its schema is read once, and
 * the copies share what the values share. The pairs can still be many, because
 * several schemas that apply to one value are a schema of their own: every
 * value, property and schema read or combined is a step, and the steps of one
 * instance are limited. A list is paid for before it is read, copied, sorted or
 * joined, so no single step grows with the document.
 *
 * Internal (not part of the public barrel).
 */
export class MarkedValues {
  private readonly budget: CopyBudget;
  private readonly described = new Map<Schema, Members>();
  /** Those of `described` with a union that leads back to them: inside another union, they can say something else */
  private readonly circular = new Set<Schema>();
  /** The schemas being read, each with the number of unions it is in */
  private readonly open = new Map<Schema, number>();
  /** The outermost schema of `open` that a union has led back to since the one being read was begun */
  private cutAt = Infinity;
  /** Whether `omit` had to leave examples out */
  lost = false;
  /** Steps of `marksNothing` */
  private searched = 0;
  private readonly combined = new Map<string, Schema>();
  /** The schemas made here, each with the ones it stands for */
  private readonly combinedOf = new Map<Schema, Partial<Record<Composition, Schema[]>>>();
  private readonly ids = new Map<Schema, number>();
  /** Of each list of variants, its schemas */
  private readonly variants = new Map<object, ReadonlySet<Schema>>();

  /** `maxNodes` is the `maxSchemaNodes` of the tool the examples are for */
  constructor(
    private readonly keyword: MarkKeyword,
    maxNodes = Infinity,
  ) {
    this.budget = {
      maxNodes: Math.min(maxNodes * STEPS_PER_NODE, MAX_STEPS),
      nodes: 0,
      exceeded: () => {
        throw new StepsExhausted();
      },
    };
  }

  /**
   * `values`, each an example of what `schema` describes, without the values
   * of the properties it marks, at every depth. The values given are not
   * changed. `undefined` when the steps run out: an example that cannot be read
   * to its end could show such a value, so the caller leaves all of them out
   * and reports it (`lost`, `recordLostExamples`). A schema that marks no property at all
   * loses nothing, however long its examples are.
   */
  omit(values: unknown[], schema: unknown): unknown[] | undefined {
    // Also when the steps ran out before
    if (values.length === 0) return values;
    try {
      return this.withoutMarked(values, schema);
    } catch (error: unknown) {
      if (!(error instanceof StepsExhausted)) throw error;
      if (this.marksNothing(schema)) return values;
      this.lost = true;
      return undefined;
    }
  }

  private withoutMarked(values: unknown[], schema: unknown): unknown[] {
    const copies = new Map<Schema, Map<object, object>>();
    const pending: { value: object; copy: object; members: Members }[] = [];
    const copyOf = (value: unknown, described: unknown): unknown => {
      // What no schema describes has no marked property
      if (!isObject(value) || !isSpecObject(described)) return value;
      const known = copies.get(described) ?? new Map<object, object>();
      copies.set(described, known);
      let copy = known.get(value);
      if (!copy) {
        copy = Array.isArray(value) ? [] : {};
        known.set(value, copy);
        pending.push({ value, copy, members: this.membersOf(described) });
      }
      return copy;
    };
    const kept = this.listOf(values).map((value) => copyOf(value, schema));
    // The list grows while it is read
    for (const { value, copy, members } of pending) {
      for (const [key, child] of this.entriesOf(value)) {
        const member = Array.isArray(value) ? members.items : (members.named.get(key) ?? members.other);
        if (!member?.marked) setOwnProperty(copy, key, copyOf(child, member?.schema));
      }
    }
    return kept;
  }

  /**
   * Whether no schema that `schema` leads to marks a property. Each is looked
   * at once, so this ends where combining them does not. `false` too when they
   * are more than the steps allowed: nobody has seen all of them then.
   */
  private marksNothing(schema: unknown): boolean {
    // A set grows while it is read, and holds a repeated member once
    const found = new Set([schema]);
    for (const node of found) {
      if (!isSpecObject(node)) continue;
      const properties = isSpecObject(node['properties']) ? Object.values(node['properties']) : [];
      const others = SCHEMA_KEYWORDS.flatMap((keyword) => node[keyword] ?? []);
      this.searched += properties.length + others.length;
      if (this.searched > this.budget.maxNodes || properties.some((property) => this.isMarked(property))) return false;
      for (const child of [...properties, ...others]) found.add(child);
    }
    return true;
  }

  private isMarked(property: unknown): boolean {
    return isSpecObject(property) && property[this.keyword] === true;
  }

  /** The members of a list, each a step; none of what is no list */
  private listOf(value: unknown): readonly unknown[] {
    if (!Array.isArray(value)) return [];
    chargeBudget(this.budget, value.length);
    return value;
  }

  /** The members of an object or list, each a step: how many there are is only known once they are listed */
  private entriesOf(value: object): [string, unknown][] {
    const entries = Object.entries(value);
    chargeBudget(this.budget, entries.length);
    return entries;
  }

  /**
   * What `schema`, with the schemas it is composed of, says of the members of a
   * value; `nesting` is the number of unions it is in.
   *
   * Unions can contain each other. One that leads back to a schema being read
   * finds nothing new there, so what the schemas on the way say depends on
   * where the reading began. Such an answer is kept only for the schema that
   * closes the circle, and used only where the reading begins at it: the
   * result is the same whatever was read before.
   */
  private membersOf(schema: Schema, nesting = 0): Members {
    const known = this.described.get(schema);
    if (known && (nesting === 0 || !this.circular.has(schema))) return known;
    const openAt = this.open.get(schema);
    if (openAt !== undefined) {
      this.cutAt = Math.min(this.cutAt, openAt);
      return { named: new Map() };
    }
    // For good: the schemas it is in the middle of are not read to their end
    chargeBudget(this.budget, nesting > MAX_NESTED_UNIONS ? Infinity : 1);
    const cutBefore = this.cutAt;
    this.cutAt = Infinity;
    this.open.set(schema, nesting);
    const members = this.join(this.partsOf(schema, nesting), 'allOf');
    this.open.delete(schema);
    const { cutAt } = this;
    this.cutAt = Math.min(cutAt, cutBefore);
    if (cutAt < nesting) return members;
    this.described.set(schema, members);
    if (cutAt === nesting) this.circular.add(schema);
    return members;
  }

  /** What the schemas that apply to a value of `schema` say of its members: each one itself, and each of its unions */
  private partsOf(schema: Schema, nesting: number): Members[] {
    const parts: Members[] = [];
    const applied = this.appliedBy(schema);
    for (const node of applied) {
      parts.push(this.ownMembers(node));
      for (const list of [node['anyOf'], node['oneOf']]) {
        const variants = this.variantsOf(list);
        if (variants.size === 0 || this.isDecided(node, variants, applied)) continue;
        chargeBudget(this.budget, variants.size);
        parts.push(
          this.join(
            [...variants].map((variant) => this.membersOf(variant, nesting + 1)),
            'anyOf',
          ),
        );
      }
    }
    return parts;
  }

  /**
   * Whether a value that `applied` describes is one of the variants of `node`
   * already. `Pet` is `oneOf: [Cat, Dog]`, and `Cat` is `allOf: [Pet, ...]`:
   * what a `Dog` is says nothing about a `Cat`, and to read all kinds of `Pet`
   * in each other would take forever.
   */
  private isDecided(node: Schema, variants: ReadonlySet<Schema>, applied: ReadonlySet<Schema>): boolean {
    // A hierarchy has many kinds, and each of them few schemas that apply
    const [few, many] = applied.size < variants.size ? [applied, variants] : [variants, applied];
    chargeBudget(this.budget, few.size);
    return [...few].some((variant) => variant !== node && many.has(variant) && this.appliedBy(variant).has(node));
  }

  /** The schemas a union lists, each once */
  private variantsOf(list: unknown): ReadonlySet<Schema> {
    if (!Array.isArray(list)) return NO_VARIANTS;
    const known = this.variants.get(list);
    if (known) return known;
    const variants = new Set(this.listOf(list).filter(isSpecObject));
    this.variants.set(list, variants);
    return variants;
  }

  /** `schema` and all that its `allOf` lists, at every level */
  private appliedBy(schema: Schema): Set<Schema> {
    // A set grows while it is read, and holds a repeated member once
    const applied = new Set([schema]);
    for (const node of applied) {
      for (const member of this.listOf(node['allOf'])) if (isSpecObject(member)) applied.add(member);
    }
    return applied;
  }

  /** What one schema says itself of the members of a value */
  private ownMembers(node: Schema): Members {
    const named = new Map<string, Member>();
    for (const [name, property] of isSpecObject(node['properties']) ? this.entriesOf(node['properties']) : []) {
      named.set(name, { marked: this.isMarked(property), schema: isSpecObject(property) ? property : undefined });
    }
    const other = node['additionalProperties'];
    const items = [node['prefixItems'], node['items']].flatMap((list) =>
      isSpecObject(list) ? [list] : this.listOf(list),
    );
    return {
      named,
      other: isSpecObject(other) ? { marked: false, schema: other } : undefined,
      // Which place of a tuple has which schema is not read: each is read as one of all of them
      items: this.combine(
        items.filter(isSpecObject).map((schema) => ({ marked: false, schema })),
        'anyOf',
      ),
    };
  }

  /**
   * What several schemas say together of the members of a value. One that does
   * not name a property says nothing of it, also as a variant of a union: most
   * objects are open, so nearly every variant could hold it, and the readOnly
   * `id` of a pet would be shown because another variant has none.
   */
  private join(parts: Members[], composition: Composition): Members {
    if (parts.length === 1) return parts[0];
    const named = new Map<string, Member[]>();
    for (const part of parts) {
      chargeBudget(this.budget, part.named.size);
      for (const [name, member] of part.named) {
        const members = named.get(name);
        if (members) members.push(member);
        else named.set(name, [member]);
      }
    }
    const others = parts.flatMap((part) => (part.other ? [{ named: part.named, other: part.other }] : []));
    chargeBudget(this.budget, named.size * others.length);
    const joined = new Map<string, Member>();
    for (const [name, members] of named) {
      // `additionalProperties` applies to a name that only another schema lists
      for (const part of others) if (!part.named.has(name)) members.push(part.other);
      joined.set(name, this.combine(members, composition)!);
    }
    return {
      named: joined,
      other: this.combine(
        others.map((part) => part.other),
        composition,
      ),
      items: this.combine(
        parts.flatMap((part) => part.items ?? []),
        composition,
      ),
    };
  }

  /**
   * Several `Member`s of one place as one, with one schema that stands for all
   * of theirs. A mark in one of several schemas that all apply counts, but of
   * several variants every one must have it: the value can be one of the other.
   */
  private combine(members: Member[], composition: Composition): Member | undefined {
    if (members.length < 2) return members[0];
    const marks = (member: Member): boolean => member.marked;
    return {
      marked: composition === 'allOf' ? members.some(marks) : members.every(marks),
      schema: this.combinedSchema(
        members.flatMap((member) => (member.schema ? [member.schema] : [])),
        composition,
      ),
    };
  }

  /** The schema that stands for all of `schemas`: the same object for the same ones, so a pair with it is read once */
  private combinedSchema(schemas: Schema[], composition: Composition): Schema | undefined {
    // The parts of a combined one, or a schema that contains itself would be combined in ever new ways
    const lists = schemas.map((schema) => this.combinedOf.get(schema)?.[composition] ?? [schema]);
    // Few schemas can stand for many, and what follows takes as long as all of these: `schemas` itself is paid for
    chargeBudget(
      this.budget,
      lists.reduce((more, list) => more + list.length - 1, 0),
    );
    const parts = [...new Set(lists.flat())];
    if (parts.length < 2) return parts[0];
    const ids = parts.map((part) => this.idOf(part)).sort((a, b) => a - b);
    const key = `${composition} ${ids.join()}`;
    let schema = this.combined.get(key);
    if (!schema) {
      const combination = { [composition]: parts };
      this.combinedOf.set(combination, combination);
      this.combined.set(key, (schema = combination));
    }
    return schema;
  }

  private idOf(schema: Schema): number {
    const id = this.ids.get(schema) ?? this.ids.size;
    this.ids.set(schema, id);
    return id;
  }
}
