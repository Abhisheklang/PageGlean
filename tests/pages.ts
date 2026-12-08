// Fixture pages served by the local test server. The prose is written for
// these tests: long enough to pass the minimum text threshold, with named
// junk blocks the cleaner is expected to remove.

export const ARTICLE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>The Fixture Times - Gardens of the North</title>
<meta name="description" content="A fixture article about northern gardens.">
</head>
<body>
<header>
  <nav>
    <a href="/news">News</a>
    <a href="/sport">Sport</a>
    <a href="/weather">Weather</a>
  </nav>
</header>
<div class="cookie-consent-banner">
  <p>We value your privacy, accept cookies to continue reading.</p>
</div>
<aside class="sidebar">
  <p>Sidebar promo text that nobody came here to read.</p>
</aside>
<main>
  <article>
    <h1>Gardens of the North</h1>
    <p>The northern garden begins in late spring, when the light returns and the soil can finally be worked by hand. Gardeners in the high valleys plant hardy greens first, then roots, and only later the tender crops that need the long days of June to establish themselves before the first cold nights arrive in September.</p>
    <p>Soil is the whole argument. The old growers say a garden is made in the years when nothing showy happens above the ground: compost turned in autumn, seaweed gathered after storms, and ash from the winter stove worked into beds that stay cold long after the lowland fields have warmed through.</p>
    <p>Water decides the rest. A northern garden sits either in the path of a reliable stream or in the rain shadow of a hill, and the two gardens want opposite care. The stream garden is drained and raised; the dry garden is sunken and mulched, and its keeper spends the summer carrying cans from a barrel that never quite fills.</p>
    <h2>What grows well</h2>
    <ul>
      <li>Kale and chard, which shrug off the early frosts</li>
      <li>Carrots and parsnips, sweetened by cold nights</li>
      <li>Potatoes, the reliable crop of every short season</li>
    </ul>
    <p>Every keeper keeps a notebook. It records the date of the last frost, the first sowing, and the varieties that failed, because memory flatters and the notebook does not. After ten years the notebook is worth more than any tool in the shed, and after twenty it is the garden's real history.</p>
    <p>Readers who keep their own records may also like <a href="/notebooks">our page on garden notebooks</a>, which collects the formats that have survived longest in working hands.</p>
  </article>
</main>
<footer>
  <p>Footer legal text, printed small at the bottom of every page.</p>
</footer>
</body>
</html>`;

export const TABLE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Planets Compared</title>
<meta name="description" content="A fixture page with a table and a code block.">
</head>
<body>
<main>
  <article>
    <h1>Planets Compared</h1>
    <p>This fixture page exists to check that tables and code survive the trip from HTML to markdown with their structure intact. The four inner planets differ in size, in distance from the Sun, and in the number of moons they carry, and the table below lines those facts up side by side so the conversion can be checked cell by cell.</p>
    <table>
      <thead>
        <tr><th>Name</th><th>Diameter (km)</th><th>Moons</th></tr>
      </thead>
      <tbody>
        <tr><td>Mercury</td><td>4879</td><td>0</td></tr>
        <tr><td>Venus</td><td>12104</td><td>0</td></tr>
        <tr><td>Earth</td><td>12742</td><td>1</td></tr>
        <tr><td>Mars</td><td>6779</td><td>2</td></tr>
      </tbody>
    </table>
    <p>The same facts, computed in code, look like this:</p>
    <pre><code>const planets = [
  { name: 'Earth', moons: 1 },
  { name: 'Mars', moons: 2 },
];
const totalMoons = planets.reduce((sum, p) =&gt; sum + p.moons, 0);</code></pre>
    <p>If the table above arrives as a markdown table and the code arrives in a fenced block, the conversion is doing its job.</p>
  </article>
</main>
</body>
</html>`;

export const JS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Rendered Late</title>
</head>
<body>
<div id="app"><p>Loading the story.</p></div>
<script>
  const app = document.getElementById('app');
  app.innerHTML = '<article><h1>Rendered Late</h1>' +
    '<p>This page carries almost no text in its raw HTML. The story is written into the page by JavaScript after the document loads, which is exactly the case a plain fetch cannot read and a browser render can.</p>' +
    '<p>A scraper that only fetches will report this page as nearly empty. A scraper that escalates to a browser when the text comes back thin will find several full paragraphs waiting here, including this one, and will return them as ordinary markdown.</p>' +
    '<p>The fixture keeps the trick simple on purpose: one script, one container, no network calls of its own, so a failure in the test means a failure in the escalation and not in the fixture.</p></article>';
</script>
</body>
</html>`;

export const ROBOTS_TXT = 'User-agent: *\nDisallow: /site/blocked\nAllow: /\n';

// A small multi-page site for the crawl and map tests. The link graph:
// the home page links to A, B, the blocked page, a missing page and one
// external page; A links on to a deep page and back home; the deep page
// links to a deeper one; B links to A. Every page carries more than the
// minimum text length so no scrape escalates to the browser.

function sitePage(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
<meta name="description" content="Fixture site page: ${title}.">
</head>
<body>
<main>
  <article>
    <h1>${title}</h1>
    ${body}
    <p>This fixture page exists so the crawl and map tests can follow a known link graph across a small site. The text on each page is written out in full sentences, long enough that the plain fetch returns a complete result and nothing about the page is left to a browser render. Each page links to its neighbours in the graph and says where those links go, so a reader of the test output can check the crawl's path against the graph drawn in the comment above these pages without opening the fixture source.</p>
  </article>
</main>
</body>
</html>`;
}

export function siteHomeHtml(externalUrl: string): string {
  return sitePage(
    'Fixture Site Home',
    `<p>The home page of the fixture site. From here the graph fans out: <a href="/site/a">page A</a> and <a href="/site/b">page B</a> carry the ordinary content, <a href="/site/blocked">the blocked page</a> is disallowed in robots.txt, <a href="/site/missing">the missing page</a> answers 404, and <a href="${externalUrl}">an external page</a> lives on another host entirely.</p>`,
  );
}

export const SITE_A_HTML = sitePage(
  'Fixture Site Page A',
  `<p>Page A sits one step from home. It links <a href="/site/deep">down to the deep page</a> and <a href="/site/">back to the home page</a>, which makes it the junction of the graph: a crawl that reaches A at depth one can reach the deep page at depth two, and can only reach the deepest page when the depth limit allows a third step.</p>`,
);

export const SITE_B_HTML = sitePage(
  'Fixture Site Page B',
  `<p>Page B is a leaf with one link, <a href="/site/a">across to page A</a>. It exists so the graph has a page that is reachable from home but leads nowhere new except through A, which is how the de-duplication in the crawl is exercised: B is discovered from home, and A is discovered from both home and B, but A must be scraped only once.</p>`,
);

export const SITE_DEEP_HTML = sitePage(
  'Fixture Site Deep Page',
  `<p>The deep page sits at depth two. It links <a href="/site/deep/deeper">one step further down</a>, to a page a shallow crawl should never see. A crawl limited to depth one stops at A and B; a crawl allowed to depth two reaches this page but not the next; only a depth of three brings the last page in.</p>`,
);

export const SITE_DEEPER_HTML = sitePage(
  'Fixture Site Deepest Page',
  `<p>The deepest page of the fixture site, at depth three from home. It links nowhere. Its only job is to be out of reach of shallow crawls and in reach of deep ones, so the depth limit can be checked by its presence or absence in the results.</p>`,
);

export const SITE_BLOCKED_HTML = sitePage(
  'Fixture Site Blocked Page',
  `<p>This page exists and answers happily when fetched directly, but the fixture robots.txt disallows it, so a polite crawl must list it as a robots failure and a map must leave it out. The text is here to prove the block is a matter of rules, not of the page being missing.</p>`,
);

export function sitemapXml(base: string): string {
  const urls = ['/site/', '/site/a', '/site/b', '/site/blocked', '/site/deep'];
  const entries = urls
    .map((path) => `  <url><loc>${base}${path}</loc></url>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries}
</urlset>`;
}

// A product page that carries the same facts in several different
// mechanisms, so the extraction tests can check which source filled
// which field: JSON-LD for the name, price and stock state, microdata
// for the rating, meta tags for the title and description, a two-column
// table for the weight, a definition list for the material, a headed
// list for the colours, and a classed span for the SKU. Version 2 is
// the same page after a small redesign: the SKU span's class is renamed
// and the SKU also appears in the definition list, which is the shape a
// recipe heal has to survive.
function productHtml(skuSpanClass: string, skuInList: boolean): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Trail Boots - North Peak Supply</title>
<meta name="description" content="Full-grain leather trail boots with a cushioned sole, made for wet northern paths and long days on stony ground.">
<meta property="og:title" content="Trail Boots at North Peak Supply">
<script type="application/ld+json">
{"@context": "https://schema.org", "@type": "Product", "name": "Trail Boots", "offers": {"@type": "Offer", "price": "129.95", "availability": "https://schema.org/InStock"}}
</script>
</head>
<body>
<main>
  <article>
    <h1>Trail Boots</h1>
    <p>These boots are built for the wet months, when the paths turn to mud and the stones stay slick until noon. The upper is one piece of leather, the sole is stitched rather than glued, and the lining dries overnight on a warm pipe, so a walker who is out again at dawn starts the day with dry feet and a boot that has already shaped itself to the foot it carries.</p>
    <div itemscope itemtype="https://schema.org/Product">
      <p>Customer rating: <span itemprop="rating">4.5</span> out of 5, from walkers who bought the boots last season and wrote back after their first long trip in them.</p>
    </div>
    <table>
      <tr><th>Weight</th><td>1.2 kg</td></tr>
      <tr><th>Sizes</th><td>UK 7 to UK 12</td></tr>
    </table>
    <dl>
      <dt>Material</dt><dd>Full-grain leather</dd>
      <dt>Care</dt><dd>Wax monthly, dry slowly</dd>${skuInList ? '\n      <dt>SKU</dt><dd>TB-2041</dd>' : ''}
    </dl>
    <h2>Colours</h2>
    <ul>
      <li>Brown</li>
      <li>Black</li>
      <li>Sand</li>
    </ul>
    <p>Keep the order reference from your receipt somewhere safe. When you write to the shop about a pair, quote the code <span class="${skuSpanClass}">TB-2041</span> so the staff can find the right boot, last and size without a long exchange of letters about which brown you meant.</p>
  </article>
</main>
</body>
</html>`;
}

export const PRODUCT_HTML = productHtml('sku', false);
export const PRODUCT_HTML_V2 = productHtml('product-code', true);

// A notice board page the monitor tests watch. Version 2 changes the
// title, renames one heading and rewrites one paragraph, so a semantic
// comparison has one of each kind of change to find.
function watchedHtml(title: string, ferryHeading: string, marketText: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
</head>
<body>
<main>
  <article>
    <h1>${title}</h1>
    <p>The harbour board is pinned up each Monday by the harbourmaster and read by everyone who works the water. It carries the ferry times, the market days and the small notices that keep a working harbour in step: lost keys, a borrowed ladder, a boat that needs a crew for the Thursday run to the island and back.</p>
    <h2>${ferryHeading}</h2>
    <p>The morning ferry leaves the stone pier at seven and returns at nine, and the evening ferry leaves at five and returns after dark. In rough weather the morning run goes first and the evening run is decided at noon, and the board is updated before the cafe opens so nobody walks down to the pier on a guess.</p>
    <h2>Market days</h2>
    <p>${marketText}</p>
  </article>
</main>
</body>
</html>`;
}

export const WATCHED_HTML = watchedHtml(
  'Harbour Notice Board',
  'Ferry times',
  'The market opens on the harbour square every Saturday at eight, with fish landed that morning, bread from the two bakeries, and the farmers from the valley farms bringing whatever the season has given them to sell.',
);

export const WATCHED_HTML_V2 = watchedHtml(
  'Harbour Notice Board and Tide Tables',
  'Ferry times and tides',
  'From this month the market opens on Fridays as well as Saturdays, starting at seven, because the valley farms asked for a second day and the square has room for the extra stalls along the harbour wall.',
);

// A three-page site for the goal-directed crawl tests: a home page
// whose two links differ sharply in how their anchor text relates to a
// goal about northern gardens.
export const GOAL_HOME_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Two Doors</title>
</head>
<body>
<main>
  <article>
    <h1>Two Doors</h1>
    <p>This small site exists so the goal crawl tests can watch a frontier choose. One door leads to <a href="/goal/gardens">northern gardens and cold-climate planting</a>, the subject the goal asks about. The other leads to <a href="/goal/office">our office history and the team</a>, which has nothing to do with the goal at all. A crawl that orders its frontier by relevance to the goal visits the gardens page first, and a crawl with a page budget of two stops there, so the order can be checked from the results alone.</p>
  </article>
</main>
</body>
</html>`;

export const GOAL_GARDENS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Northern Gardens</title>
</head>
<body>
<main>
  <article>
    <h1>Northern Gardens</h1>
    <h2>Planting in cold climates</h2>
    <p>Planting in a northern garden starts later than the seed packets suggest. The soil warms slowly, the light returns faster than the heat does, and a gardener who sows on the first bright day of April usually sows twice. The gardens that do well here are the ones planted by the calendar of the place itself: hardy greens when the ground can be worked, roots when the nights soften, and the tender crops held back until the long days of June make the season safe for them.</p>
  </article>
</main>
</body>
</html>`;

export const GOAL_OFFICE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Our Office History</title>
</head>
<body>
<main>
  <article>
    <h1>Our Office History</h1>
    <p>The office was founded in a rented room above a bakery, with two desks, one telephone and a kettle that never quite switched itself off. Over the years the team grew, the room became a floor, and the floor became the building, but the kettle is still the same one, and the morning still starts when somebody fills it. This page keeps the history of the team, its moves and its anniversaries, for anyone who wants to know how the company came to be where it is.</p>
  </article>
</main>
</body>
</html>`;

// A page with working controls, for the browser actions tests: a
// button that reveals a code, and a text input whose value the page
// echoes back. Both effects need JavaScript, so only a scrape that
// runs the actions in a browser can see them.
export const ACTIONS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Members Area</title>
</head>
<body>
<main>
  <article>
    <h1>Members Area</h1>
    <p>Welcome to the members area. This page keeps two small things behind its own controls: a door code behind a button, and a greeting that is written once a name is typed into the box. Neither is in the page in any readable form until the controls are used, which is what makes the page useful for checking that browser actions really ran.</p>
    <img src="/pixel" alt="">
    <p><label for="name-input">Your name</label><br>
    <input id="name-input" type="text"></p>
    <p id="echo"></p>
    <p><button id="reveal-btn" type="button">Show the door code</button></p>
    <div id="secret"></div>
    <p>The rest of this page is ordinary reading matter, kept here so the page has the weight of a real one. Members use the area to check the rota, read the notices that did not fit on the harbour board, and leave messages for the night keeper, who reads them all before the lamps are lit and answers the ones that need an answer by morning.</p>
    <p>Nothing else on this page moves. The button and the box are the whole machine, and a scraper that clicks and types will find both of the things they guard.</p>
  </article>
</main>
<script>
  document.getElementById('reveal-btn').addEventListener('click', function () {
    document.getElementById('secret').innerHTML = '<p>The door code is FJORD-7. It changes every Friday, and the new code is put behind this same button each week.</p>';
  });
  document.getElementById('name-input').addEventListener('input', function (event) {
    document.getElementById('echo').textContent = 'Hello, ' + event.target.value + '.';
  });
</script>
</body>
</html>`;

// A page that embeds one audio file, for the embedded-media
// transcription tests. The page text stands on its own, so a scrape
// without the transcription option reads exactly like any other page.
export const EMBED_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Harbour Sounds</title>
</head>
<body>
<main>
  <article>
    <h1>Harbour Sounds</h1>
    <p>The harbour board records the sounds of the working harbour through the year: gulls over the fish market in the morning, the ferry bell at noon, and the winches on the north pier when the fleet comes in after dark. The recording below is the short test tone the board uses to check its microphones before each session, kept here so anyone can confirm their player works before the longer recordings are published.</p>
    <p><audio controls src="/media.wav"></audio></p>
    <p>Longer recordings follow in the spring, once the board has finished checking the winter sessions and written up the notes that go with them.</p>
  </article>
</main>
</body>
</html>`;

// A page embedding four distinct audio files, for the cap test: the
// transcription option may only take the first few, however many the
// page embeds. The four addresses differ by query string and all
// serve the same tiny WAV.
export const EMBED_MANY_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Four Tones</title>
</head>
<body>
<main>
  <article>
    <h1>Four Tones</h1>
    <p>Four short tones are embedded on this page, one for each microphone position on the pier. Each is the same test tone the harbour board uses, served under its own address so a reader can play them one at a time and compare what each position hears across the water.</p>
    <p><audio controls src="/media.wav?position=1"></audio></p>
    <p><audio controls src="/media.wav?position=2"></audio></p>
    <p><audio controls src="/media.wav?position=3"></audio></p>
    <p><audio controls src="/media.wav?position=4"></audio></p>
  </article>
</main>
</body>
</html>`;

// A page whose one embedded file sits behind an address the guard
// refuses outright: the address carries credentials, which the URL
// policy rejects whether or not private addresses are allowed. The
// transcription tests use it to prove embedded media goes through the
// guard instead of being fetched directly.
export function embedGuardHtml(base: string): string {
  const guarded = base.replace('://', '://user:pass@');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Guarded Tone</title>
</head>
<body>
<main>
  <article>
    <h1>Guarded Tone</h1>
    <p>This page embeds its test tone behind an address that carries credentials in the address itself. A careful reader never follows such an address, and the transcription path must refuse it the same way the page fetch does, leaving the page text to stand on its own.</p>
    <p><audio controls src="${guarded}/media.wav"></audio></p>
  </article>
</main>
</body>
</html>`;
}

// A product page for the playground's page-pick tests. Unlike the
// extraction fixture, this page has no JSON-LD and no microdata: the
// price, the rating and the stock state exist only as visible
// elements, so the only way an extraction can return the price is
// through a selector someone picked on the page. The price element
// carries an id, the rating a class, and the stock line neither, so
// the picker has one of each selector shape to generate.
export const PICK_PRODUCT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Trail Boots - Pick Fixture</title>
</head>
<body>
<main>
  <article>
    <h1>Trail Boots</h1>
    <p>These boots are built for the wet months, when the paths turn to mud and the stones stay slick until noon. The upper is one piece of leather, the sole is stitched rather than glued, and the lining dries overnight on a warm pipe, so a walker who is out again at dawn starts the day with dry feet.</p>
    <p class="price-line">Price: <span id="price">129.95</span> pounds, post free to any address in the country.</p>
    <p>Customer rating: <span class="rating">4.5</span> out of 5, from walkers who bought the boots last season.</p>
    <p>Stock: <span>Plenty on the shelf</span> at the harbour shop, and more coming with the spring delivery.</p>
    <p>The shop keeps a small bench by the door where walkers can sit to try the boots with their own socks, and the staff will wax a new pair before it leaves if there is time before the ferry.</p>
  </article>
</main>
</body>
</html>`;

// A results page in the shape Bing serves: result blocks with the
// b_algo class and heading links wrapped in /ck/a redirect URLs whose u
// parameter carries the destination base64-encoded after an a1 marker.
// The destinations point back at this fixture server's own pages.
export function bingResultsHtml(base: string): string {
  const wrap = (target: string, title: string): string => {
    const encoded = Buffer.from(target, 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    return `<li class="b_algo"><h2><a target="_blank" href="https://www.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=a1${encoded}">${title}</a></h2><p>Snippet text.</p></li>`;
  };
  return `<!doctype html>
<html><head><title>fixture query - Search</title></head>
<body><ol id="b_results">
${wrap(`${base}/article`, 'The Fixture Times - Gardens of the North')}
${wrap(`${base}/table`, 'Planets Compared')}
</ol></body></html>`;
}
