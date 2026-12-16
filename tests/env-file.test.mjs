// The --env-file reader (src/env-file.mjs): a value ends where its line ends,
// whatever ends the line, and only spaces and tabs pad the "=". So an empty
// NAME= placeholder never takes the next line (often a secret) as its value.
// Throwaway values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { envFileEntry, envFileLastEntry, envFileLines, envFileHasEntry, envFileWord } from "../src/env-file.mjs";

/** Every line end the reader honours: LF, CRLF, a lone CR, and the other characters that end a line. */
const ENDS = [["LF", "\n"], ["CRLF", "\r\n"], ["CR", "\r"], ["VT", "\v"], ["FF", "\f"], ["NEL", "\u0085"], ["LS", " "], ["PS", " "]];
const SECRET = "sk-fake-0123456789abcdefghij";

test("an empty NAME= is no entry under every line end: the next line is never its value, and a later entry of the name applies (S4 close)", () => {
  for (const [label, end] of ENDS) {
    const text = `NANOODLE_SALE_TERMS=${end}NANOGPT_API_KEY=${SECRET}${end}`;
    assert.equal(envFileEntry(text, "NANOODLE_SALE_TERMS"), undefined, label);
    assert.equal(envFileEntry(text, "NANOODLE_SALE_TERMS", { prefixed: true }), undefined, `${label}, as SIGHUP reads it`);
    assert.equal(envFileEntry(text, "NANOGPT_API_KEY"), SECRET, `${label}: the key is read as the key`);
    assert.equal(envFileEntry(`NANOODLE_SALE_TERMS=${end}NANOODLE_SALE_TERMS=exact-1${end}`, "NANOODLE_SALE_TERMS"), "exact-1", label);
    // A value stops at its own line's end, never running into the next.
    assert.equal(envFileEntry(`NEAR_USD=3.64${end}NANOGPT_API_KEY=${SECRET}`, "NEAR_USD"), "3.64", label);
    // Padding is spaces and tabs only: a line end between NAME and "=" is not padding either.
    assert.equal(envFileEntry(`NANOODLE_SALE_TERMS${end}=exact-1`, "NANOODLE_SALE_TERMS"), undefined, label);
    assert.equal(envFileLines(`a${end}b`).length, 2, label);
  }
});

test("only spaces and tabs pad the \"=\"; quotes and surrounding spaces are removed; the first non-empty entry wins", () => {
  assert.equal(envFileEntry("NEAR_USD \t= \t\"3.64\" \t", "NEAR_USD"), "3.64");
  assert.equal(envFileEntry("NEAR_USD=1\nNEAR_USD=2", "NEAR_USD"), "1");
  assert.equal(envFileEntry("  export NEAR_USD=3.64", "NEAR_USD"), undefined, "indented or exported is read only where SIGHUP reads it");
  assert.equal(envFileEntry("\t export\tNEAR_USD=3.64", "NEAR_USD", { prefixed: true }), "3.64");
  assert.equal(envFileEntry("# NEAR_USD=1\nNEAR_USD_X=2", "NEAR_USD"), undefined);
  // A non-breaking space is not padding: the entry is not read rather than read wrongly.
  assert.equal(envFileEntry("NEAR_USD =3.64", "NEAR_USD"), undefined);
  assert.equal(envFileEntry("", "NEAR_USD"), undefined);
});

test("envFileHasEntry finds an entry, empty or not, indented or exported, on its own line only", () => {
  for (const [label, end] of ENDS) {
    assert.equal(envFileHasEntry(`A=1${end}NEAR_PRIVATE_KEY=${end}`, "NEAR_PRIVATE_KEY"), true, label);
    assert.equal(envFileHasEntry(`A=1${end} export NEAR_PRIVATE_KEY = x${end}`, "NEAR_PRIVATE_KEY"), true, label);
    assert.equal(envFileHasEntry(`A=NEAR_PRIVATE_KEY${end}NEAR_PRIVATE_KEY_OLD=x`, "NEAR_PRIVATE_KEY"), false, label);
  }
});

test("envFileWord (how NEAR_USDC is read): the first word of the first entry that has one, indented or exported too, on its own line only", () => {
  for (const [label, end] of ENDS) {
    assert.equal(envFileWord(`NEAR_USDC=${end}NEAR_USDC=1${end}`, "NEAR_USDC"), "1", `${label}: an empty entry is no entry`);
    assert.equal(envFileWord(`NEAR_USDC=${end}NANOGPT_API_KEY=${SECRET}${end}`, "NEAR_USDC"), undefined, `${label}: never the next line`);
  }
  assert.equal(envFileWord(" export NEAR_USDC = 'true' # on", "NEAR_USDC"), "true");
  assert.equal(envFileWord("NEAR_USDC=\"1\"", "NEAR_USDC"), "1");
  assert.equal(envFileWord("NEAR_USDC_X=1", "NEAR_USDC"), undefined);
});

test("a byte-order mark at the start of the file does not hide the entry on its first line, under LF and CRLF (S4 close repair 2)", () => {
  // Windows Notepad writes one; reading the file as UTF-8 keeps it as U+FEFF. Before this, every
  // reader skipped the first line's entry: a NEAR key or NEAR_USDC=1 there was silently not read.
  const BOM = "﻿";
  for (const end of ["\n", "\r\n"]) {
    const text = `${BOM}NEAR_USDC=1${end}NEAR_USD=3.64${end}`;
    assert.equal(envFileLines(text)[0], "NEAR_USDC=1", JSON.stringify(end));
    assert.equal(envFileWord(text, "NEAR_USDC"), "1", JSON.stringify(end));
    assert.equal(envFileEntry(`${BOM}NANOGPT_API_KEY=${SECRET}${end}`, "NANOGPT_API_KEY"), SECRET, JSON.stringify(end));
    assert.equal(envFileEntry(`${BOM}export NEAR_USD=4.10${end}`, "NEAR_USD", { prefixed: true }), "4.10", `${JSON.stringify(end)}, as SIGHUP reads it`);
    assert.equal(envFileHasEntry(`${BOM}NEAR_PRIVATE_KEY=x${end}`, "NEAR_PRIVATE_KEY"), true, JSON.stringify(end));
  }
  // Only one mark, and only at the very start: anywhere else it is not removed, so the entry is not read
  // rather than read wrongly.
  assert.equal(envFileWord(`${BOM}${BOM}NEAR_USDC=1`, "NEAR_USDC"), undefined);
  assert.equal(envFileWord(`A=1\n${BOM}NEAR_USDC=1`, "NEAR_USDC"), undefined);
});

test("envFileLastEntry (how NANOODLE_CUSTOM_RAILS is read): the last entry wins, an empty one included, under every line end; none is undefined (S10)", () => {
  for (const [label, end] of ENDS) {
    // A line appended to turn the switch off does, after one that turned it on.
    assert.equal(envFileLastEntry(`NANOODLE_CUSTOM_RAILS=nano${end}NANOGPT_API_KEY=${SECRET}${end}NANOODLE_CUSTOM_RAILS=${end}`, "NANOODLE_CUSTOM_RAILS"), "", label);
    assert.equal(envFileLastEntry(`NANOODLE_CUSTOM_RAILS=${end}NANOODLE_CUSTOM_RAILS="nano"${end}`, "NANOODLE_CUSTOM_RAILS"), "nano", label);
    assert.equal(envFileLastEntry(`NANOODLE_CUSTOM_RAILS=""${end}`, "NANOODLE_CUSTOM_RAILS"), "", label);
    // An empty last entry never takes the next line as its value.
    assert.equal(envFileLastEntry(`NANOODLE_CUSTOM_RAILS=${end}NANOGPT_API_KEY=${SECRET}`, "NANOODLE_CUSTOM_RAILS"), "", label);
  }
  assert.equal(envFileLastEntry(`NANOGPT_API_KEY=${SECRET}\n`, "NANOODLE_CUSTOM_RAILS"), undefined);
  // envFileEntry keeps its rule (the first entry with a value), for every other name.
  assert.equal(envFileEntry("NANOODLE_CUSTOM_RAILS=nano\nNANOODLE_CUSTOM_RAILS=\n", "NANOODLE_CUSTOM_RAILS"), "nano");
});
