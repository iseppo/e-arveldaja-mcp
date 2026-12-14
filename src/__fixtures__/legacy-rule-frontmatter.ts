// Rule concept files written by the frontmatter writer as of ddb461e2 (before
// the backslash/nested-key fix), via saveAutoBookingRule into a temp bundle, with
// the frontmatter the reader of that version returned for each. Every file the
// old writer produced must keep reading back exactly like this.
// Generated once; do not regenerate with newer code.
export const LEGACY_RULE_FRONTMATTER_FIXTURES: ReadonlyArray<{
  name: string;
  content: string;
  frontmatter: Readonly<Record<string, string>>;
}> = [
  {
    "name": "m00-plain-supplier--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: m00 Plain Supplier OÜ — bank_fees\nmatch: m00 Plain Supplier OÜ\ncategory: bank_fees\npurchase_account_id: 8610\nreason: Plain Supplier OÜ\ntimestamp: \"2026-12-11T03:29:54.768Z\"\n---\n\nAuto-booking rule for m00 Plain Supplier OÜ. Plain Supplier OÜ\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m00 Plain Supplier OÜ — bank_fees",
      "match": "m00 Plain Supplier OÜ",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "reason": "Plain Supplier OÜ",
      "timestamp": "2026-12-11T03:29:54.768Z"
    }
  },
  {
    "name": "m01-c-new-path--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: \"m01 C:\\new\\path — bank_fees\"\nmatch: \"m01 C:\\new\\path\"\ncategory: bank_fees\npurchase_account_id: 8610\nvat_rate_dropdown: \"C:\\new\\path\"\nreason: \"C:\\new\\path\"\ntimestamp: \"2026-12-11T03:29:54.772Z\"\n---\n\nAuto-booking rule for m01 C:\\new\\path. C:\\new\\path\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m01 C:\\new\\path — bank_fees",
      "match": "m01 C:\\new\\path",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "vat_rate_dropdown": "C:\\new\\path",
      "reason": "C:\\new\\path",
      "timestamp": "2026-12-11T03:29:54.772Z"
    }
  },
  {
    "name": "m02-back-slash-here--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: \"m02 back\\slash: here — bank_fees\"\nmatch: \"m02 back\\slash: here\"\ncategory: bank_fees\npurchase_account_id: 8610\nreason: \"back\\slash: here\"\ntimestamp: \"2026-12-11T03:29:54.774Z\"\n---\n\nAuto-booking rule for m02 back\\slash: here. back\\slash: here\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m02 back\\slash: here — bank_fees",
      "match": "m02 back\\slash: here",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "reason": "back\\slash: here",
      "timestamp": "2026-12-11T03:29:54.774Z"
    }
  },
  {
    "name": "m03-trailing-slash--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: \"m03 trailing slash:\\ — bank_fees\"\nmatch: \"m03 trailing slash:\\\"\ncategory: bank_fees\npurchase_account_id: 8610\nvat_rate_dropdown: \"trailing slash:\\\"\nreason: \"trailing slash:\\\"\ntimestamp: \"2026-12-11T03:29:54.775Z\"\n---\n\nAuto-booking rule for m03 trailing slash:\\. trailing slash:\\\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m03 trailing slash:\\ — bank_fees",
      "match": "m03 trailing slash:\\",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "vat_rate_dropdown": "trailing slash:\\",
      "reason": "trailing slash:\\",
      "timestamp": "2026-12-11T03:29:54.775Z"
    }
  },
  {
    "name": "m04-double-backslash-x--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: \"m04 double \\\\ backslash: x — bank_fees\"\nmatch: \"m04 double \\\\ backslash: x\"\ncategory: bank_fees\npurchase_account_id: 8610\nreason: \"double \\\\ backslash: x\"\ntimestamp: \"2026-12-11T03:29:54.779Z\"\n---\n\nAuto-booking rule for m04 double \\\\ backslash: x. double \\\\ backslash: x\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m04 double \\\\ backslash: x — bank_fees",
      "match": "m04 double \\\\ backslash: x",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "reason": "double \\\\ backslash: x",
      "timestamp": "2026-12-11T03:29:54.779Z"
    }
  },
  {
    "name": "m05-quote-inside-x--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: \"m05 quote \\\"inside\\\": x — bank_fees\"\nmatch: \"m05 quote \\\"inside\\\": x\"\ncategory: bank_fees\npurchase_account_id: 8610\nvat_rate_dropdown: \"quote \\\"inside\\\": x\"\nreason: \"quote \\\"inside\\\": x\"\ntimestamp: \"2026-12-11T03:29:54.784Z\"\n---\n\nAuto-booking rule for m05 quote \"inside\": x. quote \"inside\": x\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m05 quote \"inside\": x — bank_fees",
      "match": "m05 quote \"inside\": x",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "vat_rate_dropdown": "quote \"inside\": x",
      "reason": "quote \"inside\": x",
      "timestamp": "2026-12-11T03:29:54.784Z"
    }
  },
  {
    "name": "m06-both-mixed-q--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: \"m06 both \\\\\" mixed: \\\"q\\\" — bank_fees\"\nmatch: \"m06 both \\\\\" mixed: \\\"q\\\"\"\ncategory: bank_fees\npurchase_account_id: 8610\nreason: \"both \\\\\" mixed: \\\"q\\\"\"\ntimestamp: \"2026-12-11T03:29:54.788Z\"\n---\n\nAuto-booking rule for m06 both \\\" mixed: \"q\". both \\\" mixed: \"q\"\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m06 both \\\" mixed: \"q\" — bank_fees",
      "match": "m06 both \\\" mixed: \"q\"",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "reason": "both \\\" mixed: \"q\"",
      "timestamp": "2026-12-11T03:29:54.788Z"
    }
  },
  {
    "name": "m07-hash-tag--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: \"m07 hash # tag — bank_fees\"\nmatch: \"m07 hash # tag\"\ncategory: bank_fees\npurchase_account_id: 8610\nvat_rate_dropdown: \"hash # tag\"\nreason: \"hash # tag\"\ntimestamp: \"2026-12-11T03:29:54.793Z\"\n---\n\nAuto-booking rule for m07 hash # tag. hash # tag\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m07 hash # tag — bank_fees",
      "match": "m07 hash # tag",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "vat_rate_dropdown": "hash # tag",
      "reason": "hash # tag",
      "timestamp": "2026-12-11T03:29:54.793Z"
    }
  },
  {
    "name": "m08-colon-in-middle--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: \"m08 colon: in middle — bank_fees\"\nmatch: \"m08 colon: in middle\"\ncategory: bank_fees\npurchase_account_id: 8610\nreason: \"colon: in middle\"\ntimestamp: \"2026-12-11T03:29:54.796Z\"\n---\n\nAuto-booking rule for m08 colon: in middle. colon: in middle\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m08 colon: in middle — bank_fees",
      "match": "m08 colon: in middle",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "reason": "colon: in middle",
      "timestamp": "2026-12-11T03:29:54.796Z"
    }
  },
  {
    "name": "m09-123--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: m09 123 — bank_fees\nmatch: m09 123\ncategory: bank_fees\npurchase_account_id: 8610\nvat_rate_dropdown: \"123\"\nreason: \"123\"\ntimestamp: \"2026-12-11T03:29:54.800Z\"\n---\n\nAuto-booking rule for m09 123. 123\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m09 123 — bank_fees",
      "match": "m09 123",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "vat_rate_dropdown": "123",
      "reason": "123",
      "timestamp": "2026-12-11T03:29:54.800Z"
    }
  },
  {
    "name": "m10-2024-01-01-rent--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: m10 2024-01-01 rent — bank_fees\nmatch: m10 2024-01-01 rent\ncategory: bank_fees\npurchase_account_id: 8610\nreason: \"2024-01-01 rent\"\ntimestamp: \"2026-12-11T03:29:54.802Z\"\n---\n\nAuto-booking rule for m10 2024-01-01 rent. 2024-01-01 rent\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m10 2024-01-01 rent — bank_fees",
      "match": "m10 2024-01-01 rent",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "reason": "2024-01-01 rent",
      "timestamp": "2026-12-11T03:29:54.802Z"
    }
  },
  {
    "name": "m11-yes--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: m11 yes — bank_fees\nmatch: m11 yes\ncategory: bank_fees\npurchase_account_id: 8610\nvat_rate_dropdown: \"yes\"\nreason: \"yes\"\ntimestamp: \"2026-12-11T03:29:54.805Z\"\n---\n\nAuto-booking rule for m11 yes. yes\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m11 yes — bank_fees",
      "match": "m11 yes",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "vat_rate_dropdown": "yes",
      "reason": "yes",
      "timestamp": "2026-12-11T03:29:54.805Z"
    }
  },
  {
    "name": "m12-leading-dash--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: m12 - leading dash — bank_fees\nmatch: m12 - leading dash\ncategory: bank_fees\npurchase_account_id: 8610\nreason: \"- leading dash\"\ntimestamp: \"2026-12-11T03:29:54.808Z\"\n---\n\nAuto-booking rule for m12 - leading dash. - leading dash\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m12 - leading dash — bank_fees",
      "match": "m12 - leading dash",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "reason": "- leading dash",
      "timestamp": "2026-12-11T03:29:54.808Z"
    }
  },
  {
    "name": "m13-single-quoted--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: m13 'single' quoted — bank_fees\nmatch: m13 'single' quoted\ncategory: bank_fees\npurchase_account_id: 8610\nvat_rate_dropdown: \"'single' quoted\"\nreason: \"'single' quoted\"\ntimestamp: \"2026-12-11T03:29:54.810Z\"\n---\n\nAuto-booking rule for m13 'single' quoted. 'single' quoted\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m13 'single' quoted — bank_fees",
      "match": "m13 'single' quoted",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "vat_rate_dropdown": "'single' quoted",
      "reason": "'single' quoted",
      "timestamp": "2026-12-11T03:29:54.810Z"
    }
  },
  {
    "name": "m14-it-s-apostrophe--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: \"m14 it's: apostrophe — bank_fees\"\nmatch: \"m14 it's: apostrophe\"\ncategory: bank_fees\npurchase_account_id: 8610\nreason: \"it's: apostrophe\"\ntimestamp: \"2026-12-11T03:29:54.817Z\"\n---\n\nAuto-booking rule for m14 it's: apostrophe. it's: apostrophe\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m14 it's: apostrophe — bank_fees",
      "match": "m14 it's: apostrophe",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "reason": "it's: apostrophe",
      "timestamp": "2026-12-11T03:29:54.817Z"
    }
  },
  {
    "name": "m15-spaced--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: m15 spaced — bank_fees\nmatch: m15 spaced\ncategory: bank_fees\npurchase_account_id: 8610\nvat_rate_dropdown: spaced\nreason: spaced\ntimestamp: \"2026-12-11T03:29:54.820Z\"\n---\n\nAuto-booking rule for m15 spaced. spaced\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m15 spaced — bank_fees",
      "match": "m15 spaced",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "vat_rate_dropdown": "spaced",
      "reason": "spaced",
      "timestamp": "2026-12-11T03:29:54.820Z"
    }
  },
  {
    "name": "m16-tab-here--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: m16 tab here — bank_fees\nmatch: m16 tab here\ncategory: bank_fees\npurchase_account_id: 8610\nreason: tab here\ntimestamp: \"2026-12-11T03:29:54.824Z\"\n---\n\nAuto-booking rule for m16 tab here. tab here\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m16 tab here — bank_fees",
      "match": "m16 tab here",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "reason": "tab here",
      "timestamp": "2026-12-11T03:29:54.824Z"
    }
  },
  {
    "name": "m17-unicode-oaou-sz--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: m17 unicode õäöü ŠŽ € — bank_fees\nmatch: m17 unicode õäöü ŠŽ €\ncategory: bank_fees\npurchase_account_id: 8610\nvat_rate_dropdown: unicode õäöü ŠŽ €\nreason: unicode õäöü ŠŽ €\ntimestamp: \"2026-12-11T03:29:54.829Z\"\n---\n\nAuto-booking rule for m17 unicode õäöü ŠŽ €. unicode õäöü ŠŽ €\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m17 unicode õäöü ŠŽ € — bank_fees",
      "match": "m17 unicode õäöü ŠŽ €",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "vat_rate_dropdown": "unicode õäöü ŠŽ €",
      "reason": "unicode õäöü ŠŽ €",
      "timestamp": "2026-12-11T03:29:54.829Z"
    }
  },
  {
    "name": "m18-braces--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: m18 {braces} — bank_fees\nmatch: m18 {braces}\ncategory: bank_fees\npurchase_account_id: 8610\nreason: \"{braces}\"\ntimestamp: \"2026-12-11T03:29:54.830Z\"\n---\n\nAuto-booking rule for m18 {braces}. {braces}\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m18 {braces} — bank_fees",
      "match": "m18 {braces}",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "reason": "{braces}",
      "timestamp": "2026-12-11T03:29:54.830Z"
    }
  },
  {
    "name": "m19-line1-line2-x--bank-fees.md",
    "content": "---\ntype: SupplierBookingRule\ntitle: \"m19 line1 line2: x — bank_fees\"\nmatch: \"m19 line1 line2: x\"\ncategory: bank_fees\npurchase_account_id: 8610\nvat_rate_dropdown: \"line1 line2: x\"\nreason: \"line1 line2: x\"\ntimestamp: \"2026-12-11T03:29:54.832Z\"\n---\n\nAuto-booking rule for m19 line1 line2: x. line1 line2: x\n",
    "frontmatter": {
      "type": "SupplierBookingRule",
      "title": "m19 line1 line2: x — bank_fees",
      "match": "m19 line1 line2: x",
      "category": "bank_fees",
      "purchase_account_id": "8610",
      "vat_rate_dropdown": "line1 line2: x",
      "reason": "line1 line2: x",
      "timestamp": "2026-12-11T03:29:54.832Z"
    }
  }
];
