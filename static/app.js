"use strict";

const ui = Object.fromEntries(
  ["mode", "update", "run-status", "feed-title", "checked", "count", "cards", "archive",
    "source-context", "source-list", "schedule"].map((id) => [id, document.getElementById(id)])
);

const view = {
  date: selectedDate(),
  timer: null,
  request: 0,
  data: null,
  active: false,
  pending: false,
  beganAt: null,
  loadError: false,
  actionError: "",
  notice: "",
};

const types = {
  discussion: "Обсуждение",
  article: "Статья",
  video: "Видео",
  review: "Обзор",
  guide: "Гайд",
  news: "Новость",
};

const claimTypes = { observation: "Наблюдение.", opinion: "Мнение.", report: "Сообщение." };
const coverage = { title: "Только заголовок", excerpt: "По фрагменту" };
const sourceNames = { reddit: "Reddit", x: "X", youtube: "YouTube", web: "Сайты и вики" };
const sourceStates = {
  ok: ["Проверен", "ok"],
  fixture: ["Из архива", ""],
  partial: ["Частично", "warn"],
  unavailable: ["Недоступен", "warn"],
  quota: ["Квота исчерпана", "warn"],
  idle: ["Без вызова", ""],
};

const dayFormat = new Intl.DateTimeFormat("ru", {
  day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
});
const plurals = new Intl.PluralRules("ru");

function node(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function selectedDate() {
  const candidate = new URLSearchParams(location.search).get("date") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(candidate)) return "";
  const value = new Date(`${candidate}T00:00:00Z`);
  return Number.isNaN(value.valueOf()) || value.toISOString().slice(0, 10) !== candidate ? "" : candidate;
}

function readableDate(value) {
  if (!value) return "";
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(day.valueOf()) ? "" : dayFormat.format(day).replace(/\sг\.$/, "");
}

function dateNode(value, basis) {
  const element = node("time", "quiet", `${basis === "updated" ? "Обновлено " : ""}${readableDate(value)}`);
  element.dateTime = value;
  return element;
}

function materialCount(total) {
  const noun = { one: "материал", few: "материала", many: "материалов" };
  return `${total} ${noun[plurals.select(total)] || "материалов"}`;
}

function sourceName(raw) {
  return sourceNames[String(raw).toLowerCase()] || raw || "";
}

function externalLink(url, className, label) {
  const link = node("a", className, label);
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function originalUrl(link) {
  try {
    const url = new URL(link.url);
    if (url.protocol === "https:" || url.protocol === "http:") return url.href;
  } catch {
    return "";
  }
  return "";
}

function cardView(card) {
  const article = node("article", "card");
  const head = node("div", "card-head");
  const tags = node("div", "card-tags");
  tags.append(node("span", "type", types[card.kind] || "Публикация"));
  if (coverage[card.content_level]) {
    const limited = card.content_level === "title" ? " limited" : "";
    tags.append(node("span", `coverage${limited}`, coverage[card.content_level]));
  }
  head.append(tags);
  if (card.published_at) head.append(dateNode(card.published_at, card.date_basis));
  article.append(head, node("h3", "", card.title));
  if (card.summary) article.append(node("p", "summary", card.summary));

  const links = (card.links || []).map((link) => ({ ...link, href: originalUrl(link) }));
  if (card.claims?.length) {
    const claims = node("ul", "claims");
    for (const claim of card.claims) {
      const item = node("li");
      item.append(node("span", "claim-label", claimTypes[claim.kind] || "Источник."), claim.text || "");
      for (const index of claim.link_ids || []) {
        const source = links[index];
        if (source?.href) {
          const citation = externalLink(source.href, "citation", `[${index + 1}]`);
          citation.setAttribute("aria-label", `Источник ${index + 1}: ${source.title || sourceName(source.source)}`);
          item.append(citation);
        }
      }
      claims.append(item);
    }
    article.append(claims);
  }

  if (card.addition) {
    const addition = node("p", "addition");
    addition.append(node("strong", "", "Что добавил автор. "), card.addition);
    article.append(addition);
  }

  const originals = node("ul", "link-list");
  originals.setAttribute("aria-label", "Первоисточники");
  for (const link of links) {
    if (!link.href) continue;
    const item = node("li");
    const original = externalLink(link.href, "original");
    const text = node("span");
    text.append(node("span", "original-title", link.title || "Открыть оригинал"));
    const meta = [link.author, sourceName(link.source)].filter(Boolean);
    if (link.published_at) {
      meta.push(`${link.date_basis === "updated" ? "Обновлено " : ""}${readableDate(link.published_at)}`);
    }
    if (link.content_level === "title") meta.push(coverage.title);
    if (meta.length) text.append(node("span", "quiet", meta.join(" · ")));
    const mark = node("span", "link-mark", "↗");
    mark.setAttribute("aria-hidden", "true");
    original.append(text, mark);
    item.append(original);
    originals.append(item);
  }
  if (originals.childElementCount) article.append(originals);
  return article;
}

function renderArchive(releases) {
  const options = [new Option("Последний выпуск", "")];
  for (const item of releases) {
    const status = { partial: " · частично", failed: " · сбой" }[item.status] || "";
    options.push(new Option(`${readableDate(item.date)}${status}`, item.date));
  }
  if (view.date && !releases.some((item) => item.date === view.date)) {
    options.push(new Option(readableDate(view.date), view.date));
  }
  ui.archive.replaceChildren(...options);
  ui.archive.disabled = options.length <= 1;
}

function renderFeed(release, fallback, timezone) {
  ui["feed-title"].textContent = release
    ? `Выпуск от ${readableDate(release.date)}`
    : view.date ? `Выпуск от ${readableDate(view.date)}` : "Последний выпуск";
  ui.checked.hidden = !release?.checked_at;
  if (release?.checked_at) {
    const checked = new Date(release.checked_at);
    let text = readableDate(release.checked_at);
    if (!Number.isNaN(checked.valueOf())) {
      const formatter = new Intl.DateTimeFormat("ru", {
        day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
        timeZone: timezone,
      });
      text = formatter.format(checked);
    }
    ui.checked.textContent = `Проверено ${text}`;
  }

  ui.count.hidden = !release;
  ui.count.textContent = release ? materialCount(release.cards.length) : "";

  if (!release) {
    const description = view.date
      ? "За эту дату выпуска пока нет."
      : "Выпуск ещё не собран. Запустите обновление вручную.";
    ui.cards.replaceChildren(node("p", "notice", description));
    return;
  }

  const children = [];
  if (release.status !== "ok") {
    const failed = release.status === "failed";
    let text = failed
      ? "Проверка завершилась с ошибкой."
      : "Проверка завершилась частично.";
    if (fallback) text += " Ниже доступен выпуск с предыдущими публикациями.";
    const notice = node("p", "notice warn", text);
    const statusLink = node("a", "", "Состояние источников");
    statusLink.href = "#sources";
    notice.append(statusLink);
    children.push(notice);
  }
  if (!release.cards.length && release.status === "ok") {
    children.push(node("p", "notice", "Новых публикаций нет."));
  }
  if (fallback) {
    children.push(node("h3", "fallback-title", `Выпуск от ${readableDate(fallback.date)}`));
  }
  children.push(...(fallback || release).cards.map(cardView));
  ui.cards.replaceChildren(...children);
}

function sourceView(source, isAi = false) {
  const item = node("li");
  const headline = node("div", "source-head");
  const [label, tint] = sourceStates[source.status] || ["Проверка не выполнена", ""];
  const status = isAi && source.status === "ok" ? "Доступно" : label;
  headline.append(node("strong", "", isAi ? "ИИ-выжимка" : sourceName(source.name)), node("span", `status ${tint}`, status));
  item.append(headline);
  if (source.detail) item.append(node("p", "quiet source-detail", source.detail));
  return item;
}

function renderSources(release, mode, schedule) {
  ui["source-context"].hidden = Boolean(release) && mode !== "demo";
  ui["source-context"].textContent = release
    ? "В деморежиме используются сохранённые данные."
    : "Статусы появятся после проверки.";
  const items = (release?.sources || []).map((source) => sourceView(source));
  if (release?.ai) items.push(sourceView(release.ai, true));
  ui["source-list"].replaceChildren(...items);

  ui.schedule.hidden = !schedule;
  if (schedule) ui.schedule.textContent = `Ежедневно в ${schedule.time} · ${schedule.timezone}`;
}

function renderRun() {
  const updating = view.active || view.pending;
  ui.update.setAttribute("aria-disabled", String(updating));
  ui.update.textContent = updating ? "Обновление…" : "Обновить выпуск";
  let message = view.actionError || view.notice;
  if (updating) {
    message = Date.now() - view.beganAt > 12000
      ? "Сбор занимает больше времени. Можно продолжать читать выпуск."
      : "Проверяем источники и готовим выжимку…";
  } else if (view.data?.run.status === "error") {
    message = "Обновление прервалось. Попробуйте запустить его снова.";
  }
  if (view.loadError) {
    message = view.data
      ? "Не удалось обновить страницу. Последний загруженный выпуск доступен ниже."
      : "Не удалось загрузить дайджест. Повторяем подключение.";
  }
  if (ui["run-status"].textContent !== message) ui["run-status"].textContent = message;
}

function render(data) {
  const previous = view.data;
  const active = data.run.status === "running";
  if (active && !view.active) view.beganAt = Date.now();
  if (active) view.notice = "";
  if (!active && previous && data.run.generation !== previous.run.generation) {
    view.notice = "Сбор завершён.";
  }
  view.active = active;
  view.data = data;
  ui.mode.hidden = false;
  ui.mode.classList.toggle("live", data.mode === "live");
  ui.mode.textContent = data.mode === "demo" ? "Деморежим" : "Живой сбор";

  if (view.date !== previous?.selected || JSON.stringify(data.releases) !== JSON.stringify(previous?.releases)) {
    renderArchive(data.releases);
  }
  ui.archive.value = view.date;
  if (view.date !== previous?.selected
    || JSON.stringify(data.release) !== JSON.stringify(previous?.release)
    || JSON.stringify(data.fallback) !== JSON.stringify(previous?.fallback)) {
    renderFeed(data.release, data.fallback, data.timezone);
    renderSources(data.release, data.mode, data.schedule);
  }
  renderRun();
}

async function refresh() {
  clearTimeout(view.timer);
  const request = ++view.request;
  const date = view.date;
  const query = date ? `?date=${encodeURIComponent(date)}` : "";
  try {
    const response = await fetch(`/api/state${query}`, { cache: "no-store" });
    if (!response.ok) throw new Error("Cannot read the issue");
    const state = await response.json();
    if (request !== view.request) return;
    view.loadError = false;
    render({ ...state, selected: date });
  } catch {
    if (request !== view.request) return;
    view.loadError = true;
    if (!view.data) ui.cards.replaceChildren(node("p", "notice warn", "Выпуск пока недоступен."));
    renderRun();
  } finally {
    if (request === view.request) {
      const interval = view.active || view.pending ? 700 : view.loadError ? 4000 : 15000;
      view.timer = setTimeout(refresh, interval);
    }
  }
}

ui.update.addEventListener("click", async () => {
  if (view.active || view.pending) return;
  view.pending = true;
  view.beganAt = Date.now();
  view.actionError = "";
  view.notice = "";
  renderRun();
  try {
    const response = await fetch("/api/runs", { method: "POST" });
    if (response.status === 202 || response.status === 409) {
      view.active = true;
    } else {
      const payload = await response.json();
      view.actionError = payload.error || "Не удалось запустить обновление.";
    }
  } catch {
    view.actionError = "Не удалось запустить обновление. Проверьте подключение и повторите.";
  } finally {
    view.pending = false;
    renderRun();
    refresh();
  }
});

ui.archive.addEventListener("change", () => {
  view.date = ui.archive.value;
  const url = new URL(location.href);
  if (view.date) url.searchParams.set("date", view.date);
  else url.searchParams.delete("date");
  history.pushState(null, "", url);
  refresh();
});

window.addEventListener("popstate", () => {
  view.date = selectedDate();
  refresh();
});

refresh();
