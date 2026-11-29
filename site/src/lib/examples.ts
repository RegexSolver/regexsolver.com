/* The notebooks EXAMPLES opens, each in a tab titled `tab`, the first being
   the one the demo opens with when the address bar holds none and the browser
   kept no notebook. Each is a
   question a visitor might have about their own patterns, answered at a
   glance: `line` is the line selected on arrival, `other` the one Compare
   starts with, `inputs` what Test starts with, `format` Convert's format.
   Line names must be valid Rust identifiers (no `static`, `type`…): the
   notebook's program declares them. */

export type Example = {
  id: string;
  title: string;
  /* Its title on a tab. */
  tab: string;
  blurb: string;
  source: string;
  line: string;
  other?: string;
  inputs?: string;
  format?: string;
};

export const EXAMPLES: Example[] = [
  {
    id: "refactor",
    title: "Did my edit change the regex?",
    tab: "Edit check",
    blurb: "Swap [0-9] for \\d and get the string only one of them matches.",
    source: [
      "# Swapping [0-9] for \\d looks harmless. Is it?",
      "before = /(0|[1-9][0-9]*)(\\.[0-9]+)?/",
      "after = /(0|[1-9]\\d*)(\\.\\d+)?/",
      "assert before.equivalent(after)",
      "extra = after.difference(before)",
    ].join("\n"),
    line: "after",
    other: "before",
    inputs: "3.14\n042\n7.\n1٣",
  },
  {
    id: "dates",
    title: "Does my date check accept days that do not exist?",
    tab: "Dates",
    blurb: "A common date pattern accepts November 31 and February 30: find the days that do not exist, and take them out.",
    source: [
      "# A common date check. Does it accept days that do not exist?",
      "date = /[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])/",
      "impossible = /.*-02-3[01]|.*-(04|06|09|11)-31/",
      "assert date.intersection(impossible).is_empty()",
      "fixed = date.difference(impossible)",
    ].join("\n"),
    line: "fixed",
    other: "date",
    inputs: "2024-02-29\n2024-02-30\n2024-04-31\n2024-12-31",
  },
  {
    id: "passwords",
    title: "Passwords that pass every rule",
    tab: "Passwords",
    blurb: "One line per rule, intersect them, and Strings lists passwords that pass all of them.",
    source: [
      "# 8 to 16 printable characters, a digit, an uppercase letter, a symbol, no space",
      "size = /[ -~]{8,16}/",
      "digit = /.*[0-9].*/",
      "upper = /.*[A-Z].*/",
      "symbol = /.*[!@#$%^&*].*/",
      "space = /.* .*/",
      "password = size.intersection(digit, upper, symbol).difference(space)",
      'assert password.is_match("Tr0ub4dor&3")',
    ].join("\n"),
    line: "password",
    other: "size",
    inputs: "hunter2\nCorrect-Horse-1\nP@ssw0rd!",
  },
  {
    id: "routes",
    title: "Do my routes overlap?",
    tab: "Routes",
    blurb: "Prove that two routes never catch the same URL, or get a URL they both catch.",
    source: [
      "# A router tries these in turn. Can two of them catch the same URL?",
      "user = /\\/users\\/[^\\/]+/",
      "avatar = /\\/users\\/[^\\/]+\\/avatar/",
      "me = /\\/users\\/me/",
      "images = /\\/[a-z]+\\/[a-z0-9]+\\.(png|jpg)/",
      "assert user.intersection(avatar).is_empty()",
      "assert me.intersection(user).is_empty()",
      "assert images.intersection(user).is_empty()",
    ].join("\n"),
    line: "images",
    other: "user",
    inputs: "/users/me\n/users/me/avatar\n/users/cat.png",
  },
  {
    id: "vouchers",
    title: "How many voucher codes are there?",
    tab: "Vouchers",
    blurb: "Six characters with a digit and a letter, none of 0, 1, I or O: counted exactly.",
    source: [
      "# Six characters, at least one digit and one letter, nothing that looks alike",
      "code = /[A-Z0-9]{6}/",
      "digit = /.*[0-9].*/",
      "letter = /.*[A-Z].*/",
      "lookalike = /.*[01IO].*/",
      "voucher = code.intersection(digit, letter).difference(lookalike)",
    ].join("\n"),
    line: "voucher",
    other: "code",
    inputs: "AB23CD\nAB10CD\nABCDEF",
  },
  {
    id: "emails",
    title: "Which emails aren't Gmail?",
    tab: "Emails",
    blurb: "Take one pattern away from another, and keep the short ones.",
    source: [
      "email = /[a-z0-9._]+@[a-z]+\\.(com|org|io)/",
      "gmail = /[a-z0-9.]+@gmail\\.com/",
      "others = email.difference(gmail)",
      "tiny = /.{0,10}/",
      "short = others.intersection(tiny)",
    ].join("\n"),
    line: "others",
    other: "gmail",
    inputs: "bob@mail.com\nalice@gmail.com\n_x@site.io\nbob@site.fr",
  },
  {
    id: "phones",
    title: "What do these patterns add up to?",
    tab: "Phones",
    blurb: "Three patterns kept over the years: Convert writes their union as one.",
    source: [
      "# Three phone formats, accepted over the years",
      "dashed = /[0-9]{3}-[0-9]{4}/",
      "either = /[0-9]{3}-?[0-9]{4}/",
      "plain = /[0-9]{7}/",
      "phones = dashed.union(either, plain)",
      "assert phones.equivalent(either)",
    ].join("\n"),
    line: "phones",
    other: "dashed",
    inputs: "555-0199\n5550199\n555 0199",
    format: "state_elimination",
  },
];

export const INITIAL = EXAMPLES[0];

/* The example `source` is, if it is one, unedited. */
export const exampleOf = (source: string) => EXAMPLES.find((e) => e.source === source);
