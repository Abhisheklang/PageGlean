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

export const ROBOTS_TXT = 'User-agent: *\nAllow: /\n';
