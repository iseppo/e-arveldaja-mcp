import { describe, it, expect } from "vitest";
import { parseCSV, parseCSVLine } from "./csv.js";

describe("parseCSVLine", () => {
  it("parses simple comma-separated values", () => {
    expect(parseCSVLine("a,b,c")).toEqual(["a", "b", "c"]);
    expect(parseCSVLine("foo,bar,baz")).toEqual(["foo", "bar", "baz"]);
  });

  it("parses quoted fields containing commas", () => {
    expect(parseCSVLine('"hello, world",b,c')).toEqual(["hello, world", "b", "c"]);
    expect(parseCSVLine('a,"x,y,z",c')).toEqual(["a", "x,y,z", "c"]);
  });

  it('unescapes doubled double-quotes inside quoted fields ("" → ")', () => {
    expect(parseCSVLine('"say ""hi""",b')).toEqual(['say "hi"', "b"]);
    expect(parseCSVLine('"a""b""c"')).toEqual(['a"b"c']);
  });

  it("uses a custom delimiter", () => {
    expect(parseCSVLine("a;b;c", ";")).toEqual(["a", "b", "c"]);
    expect(parseCSVLine('"a;b";c;d', ";")).toEqual(["a;b", "c", "d"]);
  });

  it("handles empty fields", () => {
    expect(parseCSVLine("a,,c")).toEqual(["a", "", "c"]);
    expect(parseCSVLine(",b,")).toEqual(["", "b", ""]);
    expect(parseCSVLine(",,")).toEqual(["", "", ""]);
  });

  it("handles a single field", () => {
    expect(parseCSVLine("hello")).toEqual(["hello"]);
    expect(parseCSVLine('"hello"')).toEqual(["hello"]);
  });

  it("returns a single empty string for empty input", () => {
    expect(parseCSVLine("")).toEqual([""]);
  });
});

describe("parseCSV", () => {
  it("parses CRLF-delimited rows without leaving carriage returns in fields", () => {
    expect(parseCSV("ID,Note\r\n1,Jar top-up\r\n2,Other\r\n")).toEqual([
      ["ID", "Note"],
      ["1", "Jar top-up"],
      ["2", "Other"],
    ]);
  });

  it("preserves embedded newlines inside quoted fields while splitting records", () => {
    expect(parseCSV('ID,Note\r\n1,"line 1\r\nline 2"\r\n')).toEqual([
      ["ID", "Note"],
      ["1", "line 1\r\nline 2"],
    ]);
  });
});

describe("parseCSV strict syntax", () => {
  it("rejects an unterminated quoted field instead of accepting the rest of the file", () => {
    expect(() => parseCSV('a,b\n1,"2')).toThrow(/CSV syntax error at line 2: unterminated quoted field/);
    expect(() => parseCSV('a,b\n1,"2\n3,4\n')).toThrow(/line 2: unterminated quoted field/);
  });

  it("accepts spaces or tabs before an opening quote (R1-A4)", () => {
    expect(parseCSV('a,b\n1, "x,y"\n2,\t"z"')).toEqual([["a", "b"], ["1", "x,y"], ["2", "z"]]);
    expect(() => parseCSV('a,b\n1, x"y"')).toThrow(/quote inside an unquoted field/);
  });

  it("rejects a quote inside an unquoted field", () => {
    expect(() => parseCSV("a,b\n1,2\"3\"")).toThrow(/CSV syntax error at line 2: quote inside an unquoted field/);
  });

  it("rejects text after a closing quote", () => {
    expect(() => parseCSV('a,b\n1,"2"3')).toThrow(/CSV syntax error at line 2: unexpected text after a closing quote/);
    expect(() => parseCSV('"a" x,b')).toThrow(/line 1: unexpected text after a closing quote/);
  });

  it("allows spaces or tabs between a closing quote and the delimiter or line end", () => {
    expect(parseCSV('"a" ,"b"\t\n"c"  \r\n1,2')).toEqual([["a", "b"], ["c"], ["1", "2"]]);
    expect(parseCSV('"a"  ')).toEqual([["a"]]);
  });

  it("rejects a NUL (or any byte) right after a closing quote instead of ending the file there", () => {
    expect(() => parseCSV('a,b\n1,"2"\u0000x\n3,4')).toThrow(/line 2: unexpected text after a closing quote/);
    expect(() => parseCSV('1,"2"\u0000')).toThrow(/line 1: unexpected text after a closing quote/);
  });

  it("reads mixed CRLF, LF and CR record endings, also after a quoted field", () => {
    expect(parseCSV('a,b\r\n1,"2"\n3,4\r5,"6"\r\n7,8')).toEqual([
      ["a", "b"], ["1", "2"], ["3", "4"], ["5", "6"], ["7", "8"],
    ]);
    expect(() => parseCSV('a\r\n"x\ry"\r1,"2')).toThrow(/line 4: unterminated quoted field/);
  });

  it("counts lines inside quoted multiline fields when reporting the error line", () => {
    expect(() => parseCSV('a,b\n1,"x\ny"\n2,3"')).toThrow(/line 4: quote inside an unquoted field/);
  });

  it("keeps an explicitly empty quoted record", () => {
    expect(parseCSV('""')).toEqual([[""]]);
    expect(parseCSV('a\n""')).toEqual([["a"], [""]]);
    expect(parseCSV('a\n""\n')).toEqual([["a"], [""]]);
  });

  it("still accepts every well-formed shape", () => {
    expect(parseCSV('a,"b ""q"", c",""\r\n"x\ny",,z\n')).toEqual([
      ["a", 'b "q", c', ""],
      ["x\ny", "", "z"],
    ]);
    expect(parseCSV("a,b\n\n1,2")).toEqual([["a", "b"], [""], ["1", "2"]]);
    expect(parseCSV("007,0012\n")).toEqual([["007", "0012"]]);
  });
});
