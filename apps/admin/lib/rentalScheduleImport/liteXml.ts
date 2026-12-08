// Strict, bounded, single-pass XML reader for the parts of an uploaded .xlsx (TD-107, TD-109).
//
// Replaces a general-purpose DOM for rental-schedule imports. xmldom built a full W3C DOM -- about
// 1.3 KB per node -- so a 2 KB workbook at the node budget cost ~340 MB of memory (TD-107, measured
// 2026-12-07). This reader keeps only what the importer reads: element names, attributes and text, in
// small plain objects. It walks the text once, left to right, with no backtracking, so its cost is
// linear in the part's length whatever the content.
//
// It tracks quoted attribute values, comments, CDATA sections and processing instructions as it goes,
// so element depth is exact (TD-109: the previous pre-scan miscounted a quoted "/>" as a self-closing
// tag). It is at least as strict as the DOM parser it replaces: no DTD or entity declarations, only the
// five predefined entities and numeric character references, one root element, matched end tags,
// quoted and whitespace-separated attributes, XML 1.0 name characters and namespace QName rules, no
// "--" inside comments, no reserved processing-instruction targets, every prefix bound, no empty or
// reserved namespace bindings, and no two attributes with the same qualified or expanded name. Depth,
// namespace declarations and attributes per element are capped while parsing. Line breaks and
// attribute whitespace are normalised exactly as the XML specification (and xmldom) do.

export type XmlNode = XmlElement | string;

export interface XmlElement {
  /** Qualified name as written, e.g. "x:c" or "c". */
  readonly name: string;
  /** Local name (after any prefix). */
  readonly local: string;
  /** Attributes by qualified name. */
  readonly attrs: Record<string, string> | null;
  /** Prefixed attributes resolved to their namespace, as [uri, local name, value]. The URI is the
   *  shared declaration string, never copied per attribute (twelfth review). */
  readonly nsAttrs: Array<readonly [string, string, string]> | null;
  readonly children: XmlNode[] | null;
}

export interface LiteXmlLimits {
  maxDepth: number;
  maxNamespaceDeclarations: number;
  maxAttributesPerElement: number;
  /** Characters in one namespace URI (real OOXML ones are under 100). */
  maxNamespaceUriLength: number;
}

/** Thrown for anything that is not well-formed XML ('malformed') or is over a limit ('too_complex'). */
export class LiteXmlError extends Error {
  constructor(
    message: string,
    readonly kind: 'malformed' | 'too_complex',
  ) {
    super(message);
    this.name = 'LiteXmlError';
  }
}

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';

const malformed = (what: string): never => {
  throw new LiteXmlError(`Malformed XML: ${what}`, 'malformed');
};

// XML 1.0 (fifth edition) NameStartChar and NameChar, without ':' (namespaces handle it). Text is read
// as UTF-16 code units, so characters beyond the BMP arrive as surrogate pairs; both halves are
// accepted as name characters, which is what U+10000-U+EFFFF permits.
function isNameStart(c: number): boolean {
  return (
    (c >= 97 && c <= 122) || // a-z
    (c >= 65 && c <= 90) || // A-Z
    c === 95 || // _
    (c >= 0xc0 && c <= 0xd6) ||
    (c >= 0xd8 && c <= 0xf6) ||
    (c >= 0xf8 && c <= 0x2ff) ||
    (c >= 0x370 && c <= 0x37d) ||
    (c >= 0x37f && c <= 0x1fff) ||
    c === 0x200c ||
    c === 0x200d ||
    (c >= 0x2070 && c <= 0x218f) ||
    (c >= 0x2c00 && c <= 0x2fef) ||
    (c >= 0x3001 && c <= 0xd7ff) ||
    (c >= 0xd800 && c <= 0xdfff) || // surrogate halves of U+10000-U+EFFFF
    (c >= 0xf900 && c <= 0xfdcf) ||
    (c >= 0xfdf0 && c <= 0xfffd)
  );
}

function isNameChar(c: number): boolean {
  return (
    isNameStart(c) ||
    (c >= 48 && c <= 57) || // 0-9
    c === 45 || // -
    c === 46 || // .
    c === 0xb7 ||
    (c >= 0x300 && c <= 0x36f) ||
    c === 0x203f ||
    c === 0x2040
  );
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

function isXmlChar(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

/** Decodes entity and character references in [start, end). Bounded: a reference name is at most 10
 *  characters, so each '&' costs constant work. `attribute` applies attribute-value normalisation. */
function decode(text: string, start: number, end: number, attribute: boolean): string {
  let out = '';
  let run = start;
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 38 /* & */) {
      out += text.slice(run, i);
      // Look for the ';' within a fixed window only, so a run of bare '&' stays linear.
      let semi = -1;
      for (let k = i + 1, stop = Math.min(end, i + 12); k < stop; k++) {
        if (text.charCodeAt(k) === 59 /* ; */) {
          semi = k;
          break;
        }
      }
      if (semi === -1) malformed('an "&" that is not a reference');
      const ref = text.slice(i + 1, semi);
      if (ref === 'lt') out += '<';
      else if (ref === 'gt') out += '>';
      else if (ref === 'amp') out += '&';
      else if (ref === 'quot') out += '"';
      else if (ref === 'apos') out += "'";
      else if (/^#[0-9]{1,7}$/.test(ref) || /^#x[0-9a-fA-F]{1,6}$/.test(ref)) {
        const cp = ref[1] === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
        if (!isXmlChar(cp)) malformed('a character reference to an invalid character');
        out += String.fromCodePoint(cp);
      } else malformed('an undefined entity reference');
      i = semi;
      run = semi + 1;
    } else if (attribute && (c === 9 || c === 10 || c === 13)) {
      out += text.slice(run, i) + ' ';
      run = i + 1;
    }
  }
  return out + text.slice(run, end);
}

/** A namespace scope, flattened: each element that declares namespaces gets its own copy of its
 *  parent's bindings, so resolving a prefix is one lookup (eleventh review F3: walking a chain of
 *  60 nested scopes for each of 249,000 attributes took 3.5 s). Declarations are capped, so the
 *  copies are too. */
type Scope = ReadonlyMap<string, string>;
const EMPTY_SCOPE: Scope = new Map();

const XML_DECLARATION =
  /^<\?xml\s+version\s*=\s*(?:"1\.[0-9]{1,3}"|'1\.[0-9]{1,3}')(?:\s+encoding\s*=\s*(?:"[A-Za-z][A-Za-z0-9._-]{0,40}"|'[A-Za-z][A-Za-z0-9._-]{0,40}'))?(?:\s+standalone\s*=\s*(?:"(?:yes|no)"|'(?:yes|no)'))?\s*\?>$/;

/** Splits a QName into prefix and local part, enforcing the namespace rules: at most one ':', never
 *  first or last. Name characters were already checked by readName. */
function splitQName(name: string): { prefix: string; local: string } {
  const colon = name.indexOf(':');
  if (colon === -1) return { prefix: '', local: name };
  if (colon === 0 || colon === name.length - 1 || name.indexOf(':', colon + 1) !== -1) {
    malformed('a name that is not a valid qualified name');
  }
  const local = name.slice(colon + 1);
  if (!isNameStart(local.charCodeAt(0))) malformed('a name that is not a valid qualified name');
  return { prefix: name.slice(0, colon), local };
}

/**
 * Parses one XML document into a compact tree. Throws LiteXmlError. The caller is expected to have
 * applied its own size and node budgets first; this function adds exact depth, namespace and
 * attribute limits.
 */
export function parseLiteXml(input: string, limits: LiteXmlLimits): XmlElement {
  // End-of-line handling (XML 1.0 section 2.11): CRLF and lone CR become LF before parsing.
  const text = input.indexOf('\r') === -1 ? input : input.replace(/\r\n?/g, '\n');
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const begin = i;

  const stack: Array<{ el: XmlElement & { children: XmlNode[] | null }; scope: Scope }> = [];
  let root: XmlElement | null = null;
  let declarations = 0;
  // Namespace URIs seen in this document, numbered, so expanded attribute names compare cheaply.
  const namespaceIds = new Map<string, number>();
  // Position of the next '<' at or after the current attribute, reused while it is still ahead so that
  // checking every attribute value for '<' stays linear even in one enormous start tag.
  let nextLt = -1;

  const appendText = (value: string) => {
    if (!value) return;
    const top = stack[stack.length - 1]!.el as { children: XmlNode[] | null };
    if (!top.children) top.children = [value];
    else {
      const last = top.children.length - 1;
      if (typeof top.children[last] === 'string') top.children[last] += value;
      else top.children.push(value);
    }
  };

  /** Reads a name of NameChars and ':' (QName rules are checked by the caller). */
  const readName = (): string => {
    const start = i;
    const first = text.charCodeAt(i);
    if (i >= n || !(isNameStart(first) || first === 58)) malformed('a missing or invalid name');
    i++;
    for (; i < n; i++) {
      const c = text.charCodeAt(i);
      if (!(isNameChar(c) || c === 58)) break;
    }
    // Surrogate halves are only valid as a high-low pair (one character beyond the BMP).
    for (let k = start; k < i; k++) {
      const c = text.charCodeAt(k);
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = text.charCodeAt(k + 1);
        if (k + 1 >= i || d < 0xdc00 || d > 0xdfff) malformed('an unpaired surrogate in a name');
        k++;
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        malformed('an unpaired surrogate in a name');
      }
    }
    return text.slice(start, i);
  };

  while (i < n) {
    const lt = text.indexOf('<', i);
    const textEnd = lt === -1 ? n : lt;
    if (textEnd > i) {
      if (stack.length === 0) {
        for (let k = i; k < textEnd; k++) {
          if (!isSpace(text.charCodeAt(k))) malformed('content outside the root element');
        }
      } else {
        appendText(decode(text, i, textEnd, false));
      }
    }
    if (lt === -1) break;
    i = lt + 1;
    const c = text.charCodeAt(i);

    if (c === 63 /* ? */) {
      // Processing instruction. Its target is a name; targets matching "xml" in any case are reserved,
      // and only the lower-case XML declaration is allowed, and only at the very start.
      i++;
      const target = readName();
      if (target.includes(':')) malformed('a processing instruction target with a colon');
      if (target.toLowerCase() === 'xml' && (target !== 'xml' || lt !== begin)) {
        malformed('a reserved or misplaced XML declaration');
      }
      if (target === 'xml') {
        // The declaration's content is fixed by XML 1.0 (version, then optional encoding and
        // standalone). It is short; anything longer is refused before the pattern runs.
        const end = text.indexOf('?>', i);
        if (end === -1 || end - lt > 200 || !XML_DECLARATION.test(text.slice(lt, end + 2))) {
          malformed('an invalid XML declaration');
        }
      }
      const after = text.charCodeAt(i);
      if (!(isSpace(after) || (after === 63 && text.charCodeAt(i + 1) === 62))) {
        malformed('a malformed processing instruction');
      }
      const close = text.indexOf('?>', i);
      if (close === -1) malformed('an unterminated processing instruction');
      i = close + 2;
      continue;
    }

    if (c === 33 /* ! */) {
      if (text.startsWith('--', i + 1)) {
        const close = text.indexOf('-->', i + 3);
        if (close === -1) malformed('an unterminated comment');
        // "--" may not appear inside a comment. The search stops at `close` at the latest.
        if (text.indexOf('--', i + 3) < close) malformed('"--" inside a comment');
        i = close + 3;
        continue;
      }
      if (text.startsWith('[CDATA[', i + 1)) {
        if (stack.length === 0) malformed('a CDATA section outside the root element');
        const close = text.indexOf(']]>', i + 8);
        if (close === -1) malformed('an unterminated CDATA section');
        appendText(text.slice(i + 8, close));
        i = close + 3;
        continue;
      }
      return malformed('document type declarations are not allowed');
    }

    if (c === 47 /* / */) {
      i++;
      const name = readName();
      while (i < n && isSpace(text.charCodeAt(i))) i++;
      if (text.charCodeAt(i) !== 62 /* > */) malformed('an end tag that is not closed');
      i++;
      const top = stack.pop();
      if (!top || top.el.name !== name) malformed('mismatched end tag');
      continue;
    }

    // Start tag.
    if (root !== null && stack.length === 0) malformed('more than one root element');
    const name = readName();
    const qname = splitQName(name);
    let attrs: Record<string, string> | null = null;
    let declared: Map<string, string> | null = null;
    let pending: Array<{ prefix: string; local: string; value: string }> | null = null;
    let attributeCount = 0;
    let selfClosing = false;
    for (;;) {
      const before = i;
      while (i < n && isSpace(text.charCodeAt(i))) i++;
      if (i >= n) malformed('an unterminated start tag');
      const d = text.charCodeAt(i);
      if (d === 62 /* > */) {
        i++;
        break;
      }
      if (d === 47 /* / */) {
        if (text.charCodeAt(i + 1) !== 62) malformed('a "/" inside a start tag');
        i += 2;
        selfClosing = true;
        break;
      }
      if (i === before) malformed('attributes that are not separated by whitespace');
      if (++attributeCount > limits.maxAttributesPerElement) {
        throw new LiteXmlError('Too many attributes on one element', 'too_complex');
      }
      const attrName = readName();
      const aq = splitQName(attrName);
      while (i < n && isSpace(text.charCodeAt(i))) i++;
      if (text.charCodeAt(i) !== 61 /* = */) malformed('an attribute without a value');
      i++;
      while (i < n && isSpace(text.charCodeAt(i))) i++;
      const quote = text.charCodeAt(i);
      if (quote !== 34 && quote !== 39) malformed('an unquoted attribute value');
      const close = text.indexOf(quote === 34 ? '"' : "'", i + 1);
      if (close === -1) malformed('an unterminated attribute value');
      if (nextLt !== -2 && nextLt <= i) nextLt = text.indexOf('<', i + 1);
      if (nextLt === -1) nextLt = -2; // none left in the document
      if (nextLt >= 0 && nextLt < close) malformed('"<" inside an attribute value');
      const value = decode(text, i + 1, close, true);
      i = close + 1;
      attrs ??= Object.create(null) as Record<string, string>;
      if (attrName in attrs) malformed('a repeated attribute');
      attrs[attrName] = value;
      if (attrName === 'xmlns' || aq.prefix === 'xmlns') {
        if (++declarations > limits.maxNamespaceDeclarations) {
          throw new LiteXmlError('Too many namespace declarations', 'too_complex');
        }
        if (value.length > limits.maxNamespaceUriLength) {
          throw new LiteXmlError('A namespace name is too long', 'too_complex');
        }
        if (attrName === 'xmlns' && (value === XML_NS || value === XMLNS_NS)) {
          malformed('a reserved namespace used as the default namespace');
        }
        if (aq.prefix === 'xmlns') {
          // Namespaces in XML 1.0: a prefix may not be unbound, and xml/xmlns are reserved.
          if (value === '') malformed('a namespace prefix bound to an empty name');
          if (aq.local === 'xmlns') malformed('a declaration of the reserved xmlns prefix');
          if ((aq.local === 'xml') !== (value === XML_NS)) malformed('a misuse of the xml prefix');
          if (value === XMLNS_NS) malformed('a binding of the reserved xmlns namespace');
        }
        (declared ??= new Map()).set(aq.prefix === 'xmlns' ? aq.local : '', value);
      } else if (aq.prefix) {
        (pending ??= []).push({ prefix: aq.prefix, local: aq.local, value });
      }
    }

    if (stack.length + 1 > limits.maxDepth) {
      throw new LiteXmlError('Elements are nested too deeply', 'too_complex');
    }
    const parentScope = stack.length ? stack[stack.length - 1]!.scope : EMPTY_SCOPE;
    let scope = parentScope;
    if (declared) {
      const flat = new Map(parentScope);
      for (const [prefix, uri] of declared) flat.set(prefix, uri);
      scope = flat;
    }
    const resolve = (prefix: string): string | undefined =>
      prefix === 'xml' ? XML_NS : scope.get(prefix);
    if (qname.prefix && resolve(qname.prefix) === undefined) {
      malformed('an element prefix that is not declared');
    }
    let nsAttrs: Array<readonly [string, string, string]> | null = null;
    if (pending) {
      const seen = new Set<string>();
      nsAttrs = [];
      for (const a of pending) {
        const uri = resolve(a.prefix);
        if (uri === undefined) malformed('an attribute prefix that is not declared');
        let id = namespaceIds.get(uri!);
        if (id === undefined) namespaceIds.set(uri!, (id = namespaceIds.size));
        const expanded = `${id}:${a.local}`;
        if (seen.has(expanded)) malformed('two attributes with the same expanded name');
        seen.add(expanded);
        nsAttrs.push([uri!, a.local, a.value]);
      }
    }
    const el = {
      name,
      local: qname.local,
      attrs,
      nsAttrs,
      children: null as XmlNode[] | null,
    };
    if (stack.length) {
      const parent = stack[stack.length - 1]!.el;
      if (!parent.children) parent.children = [el];
      else parent.children.push(el);
    } else {
      root = el;
    }
    if (!selfClosing) stack.push({ el, scope });
  }

  if (stack.length) malformed('unclosed element');
  if (!root) malformed('no root element');
  return root!;
}

/** Child elements with the given local name, in document order. */
export function childElements(el: XmlElement, local: string): XmlElement[] {
  const out: XmlElement[] = [];
  if (el.children) {
    for (const c of el.children) if (typeof c !== 'string' && c.local === local) out.push(c);
  }
  return out;
}

/** Descendant elements (not `el` itself) with the given local name, in document order. */
export function descendantElements(el: XmlElement, local: string): XmlElement[] {
  const out: XmlElement[] = [];
  const visit = (node: XmlElement) => {
    if (!node.children) return;
    for (const c of node.children) {
      if (typeof c === 'string') continue;
      if (c.local === local) out.push(c);
      visit(c);
    }
  };
  visit(el);
  return out;
}

/** Concatenated text of every descendant (text and CDATA), like DOM textContent. */
export function textContent(el: XmlElement | undefined): string {
  if (!el?.children) return '';
  let out = '';
  for (const c of el.children) out += typeof c === 'string' ? c : textContent(c);
  return out;
}

/** Attribute by qualified name, or null. */
export function attribute(el: XmlElement, name: string): string | null {
  return el.attrs?.[name] ?? null;
}

/** Attribute by namespace URI and local name, or null. */
export function attributeNS(el: XmlElement, uri: string, local: string): string | null {
  if (!el.nsAttrs) return null;
  for (const [u, l, v] of el.nsAttrs) if (u === uri && l === local) return v;
  return null;
}
