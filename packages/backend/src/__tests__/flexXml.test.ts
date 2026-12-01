import { describe, expect, it } from 'vitest';
import {
  FLEX_XML_LIMITS,
  XmlReadError,
  decodeXmlEntities,
  parseXml,
} from '../services/brokers/flexXml.js';

describe('parseXml', () => {
  it('reads elements, attributes, text and entities', () => {
    const root = parseXml(
      '﻿<?xml version="1.0" encoding="UTF-8"?>\n<!-- note -->\n' +
        `<A x="1" y='two &amp; &#51;&#x34;'>\n  <B z="&lt;&gt;&quot;&apos;" />` +
        '<C>  text &amp; more <![CDATA[<raw> & ]]></C>\n</A>\n'
    );
    expect(root.name).toBe('A');
    expect(Object.fromEntries(root.attributes)).toEqual({ x: '1', y: 'two & 34' });
    expect(root.children.map((child) => child.name)).toEqual(['B', 'C']);
    expect(root.children[0].attributes.get('z')).toBe(`<>"'`);
    expect(root.children[1].text).toBe('  text & more <raw> & ');
    expect(root.text).toBe(''); // whitespace-only text is dropped
  });

  it('keeps attribute names out of the prototype chain', () => {
    const root = parseXml('<A __proto__="x" constructor="y" />');
    expect(root.attributes.get('__proto__')).toBe('x');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it.each([
    ['empty input', ''],
    ['text only', 'hello'],
    ['text outside the root', '<A />junk'],
    ['two roots', '<A /><B />'],
    ['unclosed element', '<A><B /></A'],
    ['mismatched close', '<A></B>'],
    ['stray close', '</A>'],
    ['duplicate attribute', '<A x="1" x="2" />'],
    ['unquoted attribute', '<A x=1 />'],
    ['unterminated attribute', '<A x="1 />'],
    ['attributes without a space', '<A x="1"y="2" />'],
    ['raw < in an attribute', '<A x="a<b" />'],
    ['unknown entity', '<A x="&nbsp;" />'],
    ['entity without semicolon', '<A x="&amp" />'],
    ['NUL character reference', '<A x="&#0;" />'],
    ['surrogate character reference', '<A x="&#xD800;" />'],
    ['out-of-range character reference', '<A x="&#x110000;" />'],
    ['DOCTYPE', '<!DOCTYPE A [<!ENTITY e "boom">]><A x="&e;" />'],
    ['processing instruction after the root', '<A><?pi x?></A>'],
    ['unclosed comment', '<A><!-- </A>'],
    ['unclosed CDATA', '<A><![CDATA[ </A>'],
    ['bad element name', '<1A />'],
  ])('refuses %s', (_label, xml) => {
    expect(() => parseXml(xml)).toThrow(XmlReadError);
  });

  it('enforces size, depth, count and text limits', () => {
    const limits = {
      ...FLEX_XML_LIMITS,
      maxLength: 200,
      maxDepth: 3,
      maxElements: 5,
      maxAttributes: 6,
      maxAttributesPerElement: 3,
      maxTextLength: 10,
    };
    expect(() => parseXml(`<A x="${'a'.repeat(200)}" />`, limits)).toThrow(XmlReadError);
    expect(() => parseXml('<A><B><C><D /></C></B></A>', limits)).toThrow(XmlReadError);
    expect(() => parseXml(`<A>${'<B />'.repeat(5)}</A>`, limits)).toThrow(XmlReadError);
    expect(() => parseXml('<A a="1" b="1" c="1" d="1" />', limits)).toThrow(XmlReadError);
    expect(() => parseXml(`<A>${'<B a="1" b="1" />'.repeat(4)}</A>`, limits)).toThrow(XmlReadError);
    expect(() => parseXml('<A>01234567890</A>', limits)).toThrow(XmlReadError);
    expect(parseXml('<A><B><C /></B></A>', limits).name).toBe('A');
  });

  it('never quotes the input in its error', () => {
    try {
      parseXml('<A secret="s3cr3t-value" secret="again" />');
    } catch (error) {
      expect(String(error)).not.toContain('s3cr3t');
      expect(JSON.stringify(error)).not.toContain('s3cr3t');
      return;
    }
    throw new Error('expected a failure');
  });

  it('stays linear on hostile input', () => {
    const big = 1_000_000;
    const hostile = [
      `<A x="${'&'.repeat(big)}" />`,
      `<A x="${'&a'.repeat(big / 2)};" />`,
      `<A>${'&#'.repeat(big / 2)}</A>`,
      '<A '.repeat(big / 3),
      `<A x="${'a'.repeat(big)}`,
      `<A>${'<!--'.repeat(big / 4)}`,
      `<A>${'<![CDATA['.repeat(big / 9)}`,
      `<A>${'<B>'.repeat(big / 3)}`,
      `<A>${'</'.repeat(big / 2)}`,
      `${'<?'.repeat(big / 2)}`,
      `<A ${'x="1" '.repeat(big / 6)}/>`,
    ];
    const started = performance.now();
    for (const xml of hostile) expect(() => parseXml(xml)).toThrow(XmlReadError);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('reads a report-sized document quickly', () => {
    const rows = Array.from(
      { length: 50_000 },
      (_, i) => `<R reportDate="2026${i}" fromCurrency="AAA" toCurrency="USD" rate="0.123" />`
    ).join('\n');
    const started = performance.now();
    const root = parseXml(`<Root>\n${rows}\n</Root>`);
    expect(root.children).toHaveLength(50_000);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe('decodeXmlEntities', () => {
  it('decodes the predefined entities and character references only', () => {
    expect(decodeXmlEntities('a &amp; b &#65;&#x42; &lt;c&gt;')).toBe('a & b AB <c>');
    expect(decodeXmlEntities('plain')).toBe('plain');
    expect(() => decodeXmlEntities('&#x;')).toThrow(XmlReadError);
    expect(() => decodeXmlEntities('&#12345678;')).toThrow(XmlReadError);
    expect(() => decodeXmlEntities('&;')).toThrow(XmlReadError);
  });
});
