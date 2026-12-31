/** The pages between a site and the console: one short text, and perhaps a form or a link. */
export interface PageContent {
  status: number;
  title: string;
  text: string;
  link?: { href: string; label: string };
  /** A form that posts back to the page's own address. */
  form?: { button: string; textarea?: { name: string; label: string } };
  /** Where the form may lead besides this origin; browsers check redirects after a post too. */
  formTarget?: string;
}

export function page(content: PageContent): Response {
  const { status, title, text, link, form, formTarget } = content;
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${<title>{title}</title>}
<style>
${STYLES}</style>
</head>
<body>
<main>
${<h1>{title}</h1>}
${<p>{text}</p>}
${
  link ? (
    <p>
      <a href={link.href}>{link.label}</a>
    </p>
  ) : (
    ""
  )
}
${form ? <Form {...form} /> : ""}
</main>
</body>
</html>
`;
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formTarget ? ` ${formTarget}` : ""}; base-uri 'none'; frame-ancestors 'none'`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    },
  });
}

const Form = ({ button, textarea }: NonNullable<PageContent["form"]>) => (
  <form method="post">
    {textarea && (
      <>
        <label for="text">{textarea.label}</label>
        <textarea id="text" name={textarea.name} maxlength="500" required />
      </>
    )}
    <button type="submit">{button}</button>
  </form>
);

const STYLES = `:root { color-scheme: light dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 1rem/1.6 system-ui, sans-serif;
  color: light-dark(#26251f, #e9e7e0); background: light-dark(#faf9f6, #1b1b19); }
main { box-sizing: border-box; width: 100%; max-width: 30rem; padding: 2rem 1.5rem; }
h1 { margin: 0 0 .5rem; font-size: 1.375rem; line-height: 1.3; }
p { margin: 0 0 1.25rem; overflow-wrap: anywhere; }
a { color: inherit; }
label { display: block; margin-bottom: .25rem; }
textarea { box-sizing: border-box; width: 100%; min-height: 7rem; margin-bottom: 1rem; padding: .5rem; font: inherit; }
button { min-height: 2.75rem; padding: 0 1.25rem; border: 0; border-radius: .5rem; font: inherit; cursor: pointer;
  color: light-dark(#fff, #1b1b19); background: light-dark(#26251f, #e9e7e0); }
`;

export const notFoundPage = () =>
  page({ status: 404, title: "Page not found", text: "There is nothing at this address." });
