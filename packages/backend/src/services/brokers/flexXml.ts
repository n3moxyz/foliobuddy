/**
 * A small, linear-time XML reader for IBKR Flex responses.
 *
 * Flex reports are attribute-based XML with no DTD. This reader accepts only what they need:
 * elements, double- or single-quoted attributes, the five predefined entities, character
 * references, comments, CDATA and a leading XML declaration. It refuses DOCTYPE and any
 * unknown entity, so no entity expansion can happen.
 *
 * Every scan moves forward with `indexOf` or a single character loop, so the work is linear
 * in the input size. No regular expression runs over untrusted text. Limits on size, depth,
 * element and attribute counts bound memory for hostile input.
 */

export interface XmlElement {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: XmlElement[];
  /** Non-whitespace text directly inside the element, with entities decoded. */
  text: string;
}

export interface XmlLimits {
  maxLength: number;
  maxDepth: number;
  maxElements: number;
  maxAttributes: number;
  maxAttributesPerElement: number;
  maxTextLength: number;
}

/** Sized for an Activity Flex report: the Phase 0 report had ~12,400 elements and ~66,000 attributes. */
export const FLEX_XML_LIMITS: XmlLimits = {
  maxLength: 20 * 1024 * 1024,
  maxDepth: 12,
  maxElements: 200_000,
  maxAttributes: 1_500_000,
  maxAttributesPerElement: 300,
  maxTextLength: 4096,
};

/** Thrown for malformed or over-limit XML. Carries no input text. */
export class XmlReadError extends Error {
  constructor() {
    super('The XML could not be read');
    this.name = 'XmlReadError';
  }
}

const MAX_NAME_LENGTH = 100;
const MAX_ENTITY_LENGTH = 10; // "#x10FFFF" is the longest reference we accept
const PREDEFINED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function fail(): never {
  throw new XmlReadError();
}

function isNameStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95; // A-Z a-z _
}

function isNameChar(code: number): boolean {
  // A-Z a-z _ 0-9 . - :
  return (
    isNameStart(code) || (code >= 48 && code <= 57) || code === 46 || code === 45 || code === 58
  );
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isBlank(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) if (!isWhitespace(text.charCodeAt(i))) return false;
  return true;
}

function decodeReference(name: string): string {
  if (Object.prototype.hasOwnProperty.call(PREDEFINED_ENTITIES, name))
    return PREDEFINED_ENTITIES[name];
  if (name.length < 2 || name[0] !== '#') fail();
  const hex = name[1] === 'x';
  const digits = name.slice(hex ? 2 : 1);
  if (!digits || !(hex ? /^[0-9A-Fa-f]{1,6}$/ : /^[0-9]{1,7}$/).test(digits)) fail();
  const code = Number.parseInt(digits, hex ? 16 : 10);
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail();
  return String.fromCodePoint(code);
}

/** Decodes entity and character references. Each `&` costs at most a bounded look-ahead. */
export function decodeXmlEntities(raw: string): string {
  let amp = raw.indexOf('&');
  if (amp === -1) return raw;
  let out = '';
  let pos = 0;
  while (amp !== -1) {
    const window = raw.slice(amp + 1, amp + 2 + MAX_ENTITY_LENGTH);
    const semi = window.indexOf(';');
    if (semi < 1) fail();
    out += raw.slice(pos, amp) + decodeReference(window.slice(0, semi));
    pos = amp + 2 + semi;
    amp = raw.indexOf('&', pos);
  }
  return out + raw.slice(pos);
}

/** Parses one XML document into a tree. Throws {@link XmlReadError} on anything unexpected. */
export function parseXml(input: string, limits: XmlLimits = FLEX_XML_LIMITS): XmlElement {
  if (input.length > limits.maxLength) fail();
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;
  let elements = 0;
  let attributes = 0;
  let pos = input.charCodeAt(0) === 0xfeff ? 1 : 0;

  const addText = (raw: string) => {
    if (isBlank(raw)) return;
    const current = stack[stack.length - 1];
    if (!current) fail(); // text outside the root element
    current.text += raw;
    if (current.text.length > limits.maxTextLength) fail();
  };

  const readName = (start: number): number => {
    if (!isNameStart(input.charCodeAt(start))) fail();
    let end = start + 1;
    while (end < input.length && isNameChar(input.charCodeAt(end))) end += 1;
    if (end - start > MAX_NAME_LENGTH) fail();
    return end;
  };

  const skipWhitespace = (start: number): number => {
    let i = start;
    while (i < input.length && isWhitespace(input.charCodeAt(i))) i += 1;
    return i;
  };

  /** Reads `<name attr="v" ...>` or `.../>` starting after `<`. Returns the index after `>`. */
  const readStartTag = (start: number): number => {
    if (root && stack.length === 0) fail(); // a second root element
    const nameEnd = readName(start);
    const element: XmlElement = {
      name: input.slice(start, nameEnd),
      attributes: new Map(),
      children: [],
      text: '',
    };
    const attrs = element.attributes as Map<string, string>;
    elements += 1;
    if (elements > limits.maxElements || stack.length + 1 > limits.maxDepth) fail();
    let i = nameEnd;
    for (;;) {
      const afterSpace = skipWhitespace(i);
      const code = input.charCodeAt(afterSpace);
      if (code === 62 /* > */ || (code === 47 /* / */ && input.charCodeAt(afterSpace + 1) === 62)) {
        const selfClosing = code === 47;
        if (stack.length) stack[stack.length - 1].children.push(element);
        else root = element;
        if (!selfClosing) stack.push(element);
        return afterSpace + (selfClosing ? 2 : 1);
      }
      if (afterSpace === i) fail(); // attributes must be separated by whitespace
      const attrEnd = readName(afterSpace);
      const attrName = input.slice(afterSpace, attrEnd);
      let eq = skipWhitespace(attrEnd);
      if (input.charCodeAt(eq) !== 61 /* = */) fail();
      eq = skipWhitespace(eq + 1);
      const quote = input[eq];
      if (quote !== '"' && quote !== "'") fail();
      const close = input.indexOf(quote, eq + 1);
      if (close === -1) fail();
      const raw = input.slice(eq + 1, close);
      if (raw.includes('<') || attrs.has(attrName)) fail();
      attrs.set(attrName, decodeXmlEntities(raw));
      attributes += 1;
      if (attributes > limits.maxAttributes || attrs.size > limits.maxAttributesPerElement) fail();
      i = close + 1;
    }
  };

  while (pos < input.length) {
    const lt = input.indexOf('<', pos);
    if (lt === -1) {
      addText(input.slice(pos));
      break;
    }
    if (lt > pos) addText(decodeXmlEntities(input.slice(pos, lt)));
    if (input.startsWith('<?', lt)) {
      if (root) fail(); // only a leading declaration
      const end = input.indexOf('?>', lt + 2);
      if (end === -1) fail();
      pos = end + 2;
    } else if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4);
      if (end === -1) fail();
      pos = end + 3;
    } else if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9);
      if (end === -1) fail();
      addText(input.slice(lt + 9, end));
      pos = end + 3;
    } else if (input.startsWith('<!', lt)) {
      fail(); // DOCTYPE and other declarations are refused
    } else if (input.startsWith('</', lt)) {
      const nameEnd = readName(lt + 2);
      const end = skipWhitespace(nameEnd);
      const open = stack.pop();
      if (input.charCodeAt(end) !== 62 || !open || open.name !== input.slice(lt + 2, nameEnd))
        fail();
      pos = end + 1;
    } else {
      pos = readStartTag(lt + 1);
    }
  }
  if (!root || stack.length) fail();
  return root;
}
