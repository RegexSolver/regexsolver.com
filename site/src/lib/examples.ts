/* The notebooks the demo starts from. Each shows one thing the crate does that
   a regex tester cannot: a difference as a pattern, an exact count, a proof
   that two patterns differ. `line` is the line selected on arrival, `other`
   the one Compare starts with, `inputs` what Match starts with. */

export type Example = {
  id: string;
  title: string;
  question: string;
  source: string;
  line: string;
  other: string;
  inputs: string;
};

export const EXAMPLES: Example[] = [
  {
    id: "email",
    title: "Email domains",
    question: "Which addresses pass the email rule but are not Gmail?",
    source: [
      'email = r"[a-z0-9._]+@[a-z]+\\.(com|org|io)"',
      'gmail = r"[a-z0-9.]+@gmail\\.com"',
      "others = email.difference(&gmail)",
      'tiny = ".{0,10}"',
      "short = others.intersection([&tiny])",
    ].join("\n"),
    line: "others",
    other: "gmail",
    inputs: "bob@mail.com\nalice@gmail.com\n_x@site.io\nbob@site.fr",
  },
  {
    id: "voucher",
    title: "Voucher codes",
    question:
      "How many 6-character codes have a letter, a digit, and none of 0, 1, I, O?",
    source: [
      'code = "[A-Z0-9]{6}"',
      'digit = ".*[0-9].*"',
      'letter = ".*[A-Z].*"',
      'lookalike = ".*[01IO].*"',
      "voucher = code.intersection([&digit, &letter]).difference(&lookalike)",
    ].join("\n"),
    line: "voucher",
    other: "code",
    inputs: "K7P2QX\nAB12CD\nZZZZZZ\n3H9M2A",
  },
  {
    id: "refactor",
    title: "Refactor check",
    question:
      "A refactor swapped [0-9] for \\d. Do both patterns match the same strings?",
    source: [
      'before = r"(0|[1-9][0-9]*)(\\.[0-9]+)?"',
      'after = r"(0|[1-9]\\d*)(\\.\\d+)?"',
      "diff = before.symmetric_difference([&after])",
    ].join("\n"),
    line: "after",
    other: "before",
    inputs: "3.14\n042\n1٣\n7.",
  },
];

export const DEFAULT_EXAMPLE = EXAMPLES[0];
