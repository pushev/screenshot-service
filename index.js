const express = require('express');
const { chromium } = require('playwright');

const app = express();
const PORT = process.env.PORT || 3001;

let browser = null;

async function getBrowser() {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({
      headless: true,
      args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
    });
  }
  return browser;
}

// Parse ticket data from page text
function parseTicketBlock(lines) {
  const price = lines.find(l => /^\d[\d\s]*₽$/.test(l)) || '';
  const baggageWithPrice = lines.find(l => /с багажом/i.test(l));
  const baggageIncluded = lines.find(l => /^Багаж\s+\d+\s*кг/i.test(l));
  const baggageLine = baggageWithPrice || (baggageIncluded ? `${baggageIncluded} (включён)` : 'Багаж не включён');
  const handLuggage = lines.find(l => /ручная кладь/i.test(l)) || '';
  const isCharter = lines.some(l => /чартер/i.test(l));

  const timePattern = /^\d{1,2}:\d{2}$/;
  const times = lines.filter(l => timePattern.test(l));
  const durationLine = lines.find(l => /в пути/.test(l)) || '';

  const cities = [];
  const airports = [];
  const dates = [];
  const dateRegex = /\d+\s+(янв|фев|мар|апр|мая|июн|июл|авг|сен|окт|ноя|дек|января|февраля|марта|апреля|июня|июля|августа|сентября|октября|ноября|декабря)/i;
  const NOT_CITIES = new Set(['Чартер', 'Пересадка', 'Багаж', 'Тариф', 'Эконом', 'Бизнес', 'Комфорт']);

  for (const line of lines) {
    if (/^[А-Яа-яёЁ\s-]+$/.test(line) && line.length > 2 && line.length < 30 && !NOT_CITIES.has(line.trim())) {
      cities.push(line);
    }
    if (/^[A-Z]{3}$/.test(line)) airports.push(line);
    if (dateRegex.test(line)) dates.push(line);
  }

  return {
    price,
    priceNum: parseInt(price.replace(/\s/g, '').replace('₽', ''), 10) || 0,
    baggageInfo: baggageLine,
    handLuggage,
    departTime: times[0] || '',
    arriveTime: times[1] || '',
    duration: durationLine,
    stops: /прямой/.test(durationLine) ? 'Прямой рейс' : durationLine.match(/(\d+\s*пересадк[аи])/)?.[1] || '',
    originCity: cities[0] || '',
    destCity: cities[1] || '',
    originAirport: airports[0] || '',
    destAirport: airports[1] || '',
    departDate: dates[0] || '',
    arriveDate: dates[1] || '',
    isCharter,
  };
}

// Main scrape endpoint
app.get('/scrape', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: 'url required' });

  console.log(`Scraping: ${url}`);
  const b = await getBrowser();
  const context = await b.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 2,
    locale: 'ru-RU',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
  });

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => document.body.innerText.includes('Самый дешёвый'), { timeout: 20000 });
    await page.waitForFunction(() => !document.querySelector('[class*="stripes_state_started"]'), { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1000);

    // Accept cookies
    const cookieBtn = await page.$('button:has-text("без проблем")');
    if (cookieBtn) { await cookieBtn.click(); await page.waitForTimeout(500); }

    const rawText = await page.evaluate(() => document.body.innerText || '');

    // Parse cheapest
    const cheapestData = await page.evaluate(() => {
      const text = document.body.innerText || '';
      const block = text.split('Самый дешёвый')[1];
      if (!block) return null;
      const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
      const cutIdx = lines.findIndex((l, i) => i > 2 && /Единственный|Самый быстрый|Самый дешёвый с удобной/.test(l));
      return cutIdx > 0 ? lines.slice(0, cutIdx) : lines.slice(0, 20);
    });

    // Parse direct
    const directData = await page.evaluate(() => {
      const text = document.body.innerText || '';
      const block = text.split(/Единственный прямой/)[1];
      if (!block) return null;
      const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
      const cutIdx = lines.findIndex((l, i) => i > 2 && /Самый|Единственный/.test(l));
      return cutIdx > 0 ? lines.slice(0, cutIdx) : lines.slice(0, 20);
    });

    if (!cheapestData) {
      const fallback = await page.screenshot({ type: 'png', clip: { x: 295, y: 130, width: 760, height: 350 } });
      res.json({ screenshot: fallback.toString('base64'), ticket: null, rawText });
      return;
    }

    const cheapest = parseTicketBlock(cheapestData);
    let directPrice = null, directPriceNum = null;
    if (directData) {
      const direct = parseTicketBlock(directData);
      directPrice = direct.price;
      directPriceNum = direct.priceNum;
    }

    const preferDirect = directPriceNum !== null && cheapest.priceNum > 0 &&
      (directPriceNum - cheapest.priceNum) / cheapest.priceNum < 0.2;

    // Find card and take screenshot
    const badgeToFind = preferDirect ? 'Единственный прямой' : 'Самый дешёвый';
    const cardElement = await page.evaluateHandle((badge) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (node.textContent?.includes(badge)) {
          let el = node.parentElement;
          let depth = 0;
          while (el && depth < 15) {
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            const hasBg = style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent';
            if (rect.width > 500 && rect.width < 950 && rect.height > 120 && rect.height < 400 && hasBg) return el;
            el = el.parentElement;
            depth++;
          }
          break;
        }
      }
      return null;
    }, badgeToFind);

    let screenshot;
    let airlines = [];
    const el = cardElement.asElement();

    if (el) {
      // Extract airlines from logos
      airlines = await page.evaluate(card => {
        const imgs = card.querySelectorAll('img');
        const result = [];
        for (const img of imgs) {
          if (img.src.includes('al_square') && img.src.includes('fit:120') && img.alt) {
            if (!result.includes(img.alt)) result.push(img.alt);
          }
        }
        return result;
      }, el);

      // Clean up card for screenshot
      await page.evaluate(card => {
        card.style.paddingTop = '12px';
        card.style.borderRadius = '0';
        card.style.overflow = 'visible';
        document.querySelectorAll('[role="tooltip"], [class*="tooltip"], [class*="popover"], [class*="hint"], [class*="onboarding"]').forEach(e => e.style.display = 'none');
        const buttons = card.querySelectorAll('button, [role="button"]');
        const cardRect = card.getBoundingClientRect();
        for (const btn of buttons) {
          const rect = btn.getBoundingClientRect();
          if (rect.right > cardRect.right - 120 && rect.top < cardRect.top + 80) btn.style.display = 'none';
        }
        card.scrollIntoView({ block: 'center' });
      }, el);
      await page.waitForTimeout(300);
      screenshot = await el.screenshot({ type: 'png' });
    } else {
      screenshot = await page.screenshot({ type: 'png', clip: { x: 295, y: 130, width: 760, height: 350 } });
    }

    const ticket = preferDirect && directData ? {
      ...parseTicketBlock(directData),
      priceNum: directPriceNum,
      airlines,
      directPrice: cheapest.price,
      directPriceNum: cheapest.priceNum,
      preferDirect: true,
    } : {
      ...cheapest,
      airlines,
      directPrice,
      directPriceNum,
      preferDirect: false,
    };

    console.log(`Done: ${ticket.priceNum}₽, airlines: ${airlines.join(', ') || 'unknown'}`);
    res.json({ screenshot: screenshot.toString('base64'), ticket, rawText });
  } catch (err) {
    console.error('Scrape error:', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    await context.close();
  }
});

app.get('/health', (_, res) => res.json({ status: 'ok' }));

app.listen(PORT, () => console.log(`Screenshot service on port ${PORT}`));
