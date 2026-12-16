// Turns the response schemas in routes/api2/openapi.ts into the field tables
// on /api/2/docs/. The tables used to be hand-written .njk files and drifted
// from the API (a dozen fields missing, an `mp` object no response ever had);
// generating them from the spec means openapi.test.ts's route check and the
// spec's own accuracy now cover the docs page too.

type Schema = Record<string, unknown>;

export interface FieldRow {
  name: string;
  depth: number;
  type: string;
  description: string;
  deprecated: boolean;
}

export interface OperationParam {
  name: string;
  in: string;
  required: boolean;
  description: string;
  example: string | null;
}

export interface Operation {
  summary: string;
  description: string;
  params: OperationParam[];
  // s-maxage of a successful response, from its Cache-Control example.
  cacheSeconds: number | null;
}

export interface FieldTable {
  rows: FieldRow[];
  // True when the rows describe each GeoJSON feature's `properties`, for an
  // endpoint (/donationpoints/) that has no plain JSON form.
  geojsonProperties: boolean;
}

// Scalar component schemas whose name says more than their JSON type does.
const REF_TYPE_LABELS: Record<string, string> = {
  Timestamp: "Date and time",
  LatLng: "Latitude and longitude",
};

const FORMAT_LABELS: Record<string, string> = {
  uri: "URL",
  uuid: "UUID",
  email: "Email address",
  date: "Date",
};

const TYPE_LABELS: Record<string, string> = {
  string: "String",
  integer: "Integer",
  number: "Number",
  boolean: "Boolean",
  object: "Object",
};

const MAX_DEPTH = 6;

interface Resolved {
  schema: Schema;
  refName: string | null;
}

export class OpenApiFields {
  constructor(private readonly spec: Schema) {}

  private lookup(ref: string): Resolved {
    const parts = ref.replace(/^#\//, "").split("/");
    let node: unknown = this.spec;
    for (const part of parts) node = (node as Schema)[part];
    if (!node || typeof node !== "object") throw new Error(`Unresolvable $ref ${ref}`);
    return { schema: node as Schema, refName: parts[parts.length - 1] ?? null };
  }

  // Follows $refs, keeping the outermost description, which is how OpenAPI
  // 3.1 lets a reference override it.
  private resolve(schema: Schema): Resolved {
    let current = schema;
    let refName: string | null = null;
    const overrides: Schema = {};
    for (const key of ["description", "deprecated"]) {
      if (key in schema) overrides[key] = schema[key];
    }
    while (typeof current.$ref === "string") {
      const found = this.lookup(current.$ref);
      refName ??= found.refName;
      current = found.schema;
    }
    return { schema: { ...current, ...overrides }, refName };
  }

  // Splits anyOf/oneOf into its non-null branches, noting whether null is
  // allowed. `type: ["string", "null"]` counts as nullable too.
  private branches(schema: Schema): { branches: Resolved[]; nullable: boolean } {
    const union = (schema.anyOf ?? schema.oneOf) as Schema[] | undefined;
    if (!union) {
      const types = schema.type;
      return { branches: [{ schema, refName: null }], nullable: Array.isArray(types) && types.includes("null") };
    }
    let nullable = false;
    const branches: Resolved[] = [];
    for (const branch of union) {
      const resolved = this.resolve(branch);
      if (resolved.schema.type === "null") nullable = true;
      else branches.push(resolved);
    }
    return { branches, nullable };
  }

  private typeLabel(resolved: Resolved): string {
    const { schema, refName } = resolved;
    const refLabel = refName ? REF_TYPE_LABELS[refName] : undefined;
    if (refLabel) return refLabel;
    if ("const" in schema) return JSON.stringify(schema.const);
    const types = Array.isArray(schema.type) ? (schema.type as string[]).filter((t) => t !== "null") : [schema.type as string];
    const type = types[0];
    if (type === "array") {
      const item = this.resolve((schema.items as Schema) ?? {});
      const { branches } = this.branches(item.schema);
      const itemSchema = branches[0];
      if (!itemSchema) return "List";
      const itemType = this.typeLabel({ schema: itemSchema.schema, refName: itemSchema.refName ?? item.refName });
      if (itemType === "Object") return "List of objects";
      return `List of ${/^[A-Z]+$/.test(itemType) ? itemType : itemType.toLowerCase()}s`;
    }
    const formatLabel = typeof schema.format === "string" ? FORMAT_LABELS[schema.format] : undefined;
    if (formatLabel) return formatLabel;
    if (type === "string" && Array.isArray(schema.enum)) return "String";
    return TYPE_LABELS[type ?? ""] ?? (schema.properties ? "Object" : "Any");
  }

  // The object whose properties become child rows: the schema itself, or the
  // item schema of a list of objects.
  private childObject(schema: Schema): Schema | null {
    if (schema.properties) return schema;
    if (schema.type === "array" || (Array.isArray(schema.type) && schema.type.includes("array"))) {
      const item = this.resolve((schema.items as Schema) ?? {});
      const { branches } = this.branches(item.schema);
      const objects = branches.filter((b) => b.schema.properties);
      if (objects.length === 1) return objects[0]!.schema;
    }
    return null;
  }

  private rowsFor(object: Schema, depth: number, rows: FieldRow[]): void {
    const properties = (object.properties ?? {}) as Record<string, Schema>;
    for (const [name, raw] of Object.entries(properties)) {
      const outer = this.resolve(raw);
      const { branches, nullable } = this.branches(outer.schema);
      const labels = [...new Set(branches.map((b) => this.typeLabel({ schema: b.schema, refName: b.refName ?? outer.refName })))];
      const type = labels.join(" or ") + (nullable ? " or null" : "");
      const description = (outer.schema.description as string | undefined) ?? (branches[0]?.schema.description as string | undefined) ?? "";
      rows.push({
        name,
        depth,
        type,
        description,
        deprecated: outer.schema.deprecated === true,
      });
      if (depth >= MAX_DEPTH || branches.length !== 1) continue;
      const child = this.childObject(branches[0]!.schema);
      if (child) this.rowsFor(child, depth + 1, rows);
    }
  }

  // The plain JSON shape of a successful GET on `path` (as written in the
  // spec's `paths`). A list endpoint is described by its items, and a
  // GeoJSON alternative is left out, since the JSON form is what the table
  // explains. A GeoJSON-only endpoint is described by its features'
  // properties.
  table(path: string): FieldTable {
    const paths = this.spec.paths as Record<string, Schema>;
    const op = (paths[path]?.get ?? null) as Schema | null;
    if (!op) throw new Error(`No GET ${path} in the spec`);
    const ok = ((op.responses as Schema)["200"] ?? {}) as Schema;
    const json = (((ok.content as Schema)?.["application/json"] ?? {}) as Schema).schema as Schema | undefined;
    if (!json) throw new Error(`No JSON 200 for ${path}`);

    const isCollection = (r: Resolved): boolean =>
      ((r.schema.properties as Record<string, Schema> | undefined)?.type?.const ?? null) === "FeatureCollection";

    const { branches } = this.branches(this.resolve(json).schema);
    const plain = branches.find((b) => !isCollection(b));
    if (plain) {
      const root = this.childObject(plain.schema);
      if (!root) throw new Error(`Response for ${path} is not an object or list of objects`);
      const rows: FieldRow[] = [];
      this.rowsFor(root, 0, rows);
      return { rows, geojsonProperties: false };
    }

    const collection = branches[0]!;
    const feature = this.childObject(this.resolve((collection.schema.properties as Record<string, Schema>).features!).schema);
    const props = feature && this.resolve((feature.properties as Record<string, Schema>).properties!).schema;
    if (!props?.properties) throw new Error(`No feature properties for ${path}`);
    const rows: FieldRow[] = [];
    this.rowsFor(props, 0, rows);
    return { rows, geojsonProperties: true };
  }

  // What the docs page says about a GET on `path` besides its fields.
  operation(path: string): Operation {
    const op = this.op(path);
    const params = ((op.parameters ?? []) as Schema[]).map((raw) => {
      const param = this.resolve(raw).schema;
      return {
        name: param.name as string,
        in: param.in as string,
        required: param.required === true,
        description: (param.description as string | undefined) ?? "",
        example: typeof param.example === "string" ? param.example : null,
      };
    });
    const ok = this.resolve(((op.responses as Schema)["200"] ?? {}) as Schema).schema;
    const header = (ok.headers as Record<string, Schema> | undefined)?.["Cache-Control"];
    const example = header ? ((this.resolve(header).schema.schema as Schema | undefined)?.example as string | undefined) : undefined;
    const sMaxAge = example ? /s-maxage=(\d+)/.exec(example) : null;
    return {
      summary: (op.summary as string | undefined) ?? "",
      description: (op.description as string | undefined) ?? "",
      params,
      cacheSeconds: sMaxAge ? Number(sMaxAge[1]) : null,
    };
  }

  private op(path: string): Schema {
    const paths = this.spec.paths as Record<string, Schema>;
    const op = (paths[path]?.get ?? null) as Schema | null;
    if (!op) throw new Error(`No GET ${path} in the spec`);
    return op;
  }

  // The `format` values a GET on `path` accepts, in the spec's order.
  formats(path: string): string[] {
    const paths = this.spec.paths as Record<string, Schema>;
    const op = (paths[path]?.get ?? null) as Schema | null;
    for (const raw of (op?.parameters ?? []) as Schema[]) {
      const param = this.resolve(raw).schema;
      if (param.name === "format") return [...((param.schema as Schema).enum as string[])];
    }
    return [];
  }
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

// The spec's descriptions use `backticks` for field names and values. Escaped
// first, so the only markup that can come out is the <code> added here.
export function descriptionHtml(text: string): string {
  const escaped = text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);
  return escaped.replace(/`([^`]+)`/g, "<code>$1</code>");
}
