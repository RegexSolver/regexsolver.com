/* The notebook the demo opens with when the address bar holds none: a
   difference returned as a pattern, with Compare and Match ready to try.
   `line` is the line selected on arrival, `other` the one Compare starts with,
   `inputs` what Match starts with. */

export const INITIAL = {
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
};
