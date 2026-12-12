"use client";

import type { Card, DigestState, PublicationLink, Release, SourceStatus } from "./digest-state";
import { useDigest } from "./use-digest";

const publicationTypes = {
  discussion: "Обсуждение",
  article: "Статья",
  video: "Видео",
  review: "Обзор",
  guide: "Гайд",
  news: "Новость",
};
const claimTypes = { observation: "Наблюдение.", opinion: "Мнение.", report: "Сообщение." };
const coverage = { title: "Только заголовок", excerpt: "По фрагменту", description: "По описанию", video: "По видео" };
const sourceNames = new Map([
  ["reddit", "Reddit"], ["x", "X"], ["youtube", "YouTube"], ["web", "Сайты и вики"],
]);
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
const pluralRules = new Intl.PluralRules("ru");
const materialNouns: Partial<Record<Intl.LDMLPluralRule, string>> = {
  one: "материал", few: "материала", many: "материалов",
};
const externalLink = { target: "_blank", rel: "noopener noreferrer" };

function readableDate(value: string) {
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(day.valueOf()) ? "" : dayFormat.format(day).replace(/\sг\.$/, "");
}

function publicationDate(value: string, basis: PublicationLink["date_basis"]) {
  return `${basis === "updated" ? "Обновлено " : ""}${readableDate(value)}`;
}

function checkedAt(value: string, timezone?: string) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return readableDate(value);
  return new Intl.DateTimeFormat("ru", {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: timezone,
  }).format(date);
}

function materialCount(total: number) {
  return `${total} ${materialNouns[pluralRules.select(total)] ?? "материалов"}`;
}

function sourceName(source = "") {
  return sourceNames.get(source.toLowerCase()) ?? source;
}

function safeUrl(link: PublicationLink): string | null {
  try {
    const url = new URL(link.url);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function originalCoverage(link: PublicationLink, level = link.content_level) {
  if (link.content_basis === "video") return coverage.video;
  if (level === "title") return coverage.title;
  if (level === "excerpt" && sourceName(link.source) === "YouTube") return coverage.description;
  return "";
}

function OriginalLink({ link, href }: { link: PublicationLink; href: string }) {
  const meta = [link.author, sourceName(link.source)].filter(Boolean);
  if (link.published_at) meta.push(publicationDate(link.published_at, link.date_basis));
  const label = originalCoverage(link);
  if (label) meta.push(label);

  return (
    <a href={href} className="original" {...externalLink}>
      <span>
        <span className="original-title">{link.title || "Открыть оригинал"}</span>
        {meta.length ? <span className="quiet">{meta.join(" · ")}</span> : null}
      </span>
      <span className="link-mark" aria-hidden="true">↗</span>
    </a>
  );
}

function PublicationCard({ card }: { card: Card }) {
  const links = (card.links || []).map((link) => ({ link, href: safeUrl(link) }));
  const originals = links.flatMap(({ link, href }) => href ? [{ link, href }] : []);
  const singleVideoCoverage = card.kind === "video" && links.length === 1 && originals.length === 1
    ? originalCoverage(originals[0].link, originals[0].link.content_level ?? card.content_level)
    : "";
  const contentLabel = singleVideoCoverage || (card.content_level !== "full" && card.content_level
    ? coverage[card.content_level] : "");

  return (
    <article className="card">
      <div className="card-head">
        <div className="card-tags">
          <span className="type">{publicationTypes[card.kind] || "Публикация"}</span>
          {contentLabel ? (
            <span className={contentLabel === coverage.title ? "coverage limited" : "coverage"}>
              {contentLabel}
            </span>
          ) : null}
        </div>
        {card.published_at ? (
          <time className="quiet" dateTime={card.published_at}>
            {publicationDate(card.published_at, card.date_basis)}
          </time>
        ) : null}
      </div>
      <h3>{card.title}</h3>
      {card.summary ? <p className="summary">{card.summary}</p> : null}
      {card.claims?.length ? (
        <ul className="claims">
          {card.claims.map((claim, index) => (
            <li key={index}>
              <span className="claim-label">{claimTypes[claim.kind] || "Источник."}</span>
              {claim.text}
              {claim.link_ids?.map((linkIndex) => {
                const source = links[linkIndex];
                if (!source?.href) return null;
                return (
                  <a
                    key={linkIndex}
                    href={source.href}
                    className="citation"
                    aria-label={`Источник ${linkIndex + 1}: ${source.link.title || sourceName(source.link.source)}`}
                    {...externalLink}
                  >
                    [{linkIndex + 1}]
                  </a>
                );
              })}
            </li>
          ))}
        </ul>
      ) : null}
      {card.addition ? <p className="addition"><strong>Что добавил автор. </strong>{card.addition}</p> : null}
      {originals.length ? (
        <ul className="link-list" aria-label="Первоисточники">
          {originals.map(({ link, href }, index) => (
            <li key={index}><OriginalLink link={link} href={href} /></li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

function Archive({
  releases = [], date, chooseDate,
}: {
  releases?: DigestState["releases"];
  date: string;
  chooseDate: (date: string) => void;
}) {
  const missingDate = date && !releases.some((release) => release.date === date);

  return (
    <section className="panel archive">
      <h2><label htmlFor="archive">Архив выпусков</label></h2>
      <select
        id="archive"
        value={date}
        disabled={!releases.length && !date}
        onChange={(event) => chooseDate(event.target.value)}
      >
        <option value="">Последний выпуск</option>
        {releases.map((release) => (
          <option value={release.date} key={release.date}>
            {readableDate(release.date)}
            {release.status === "partial" ? " · частично" : release.status === "failed" ? " · сбой" : ""}
          </option>
        ))}
        {missingDate ? <option value={date}>{readableDate(date)}</option> : null}
      </select>
    </section>
  );
}

function ReleaseCards({ release, fallback }: { release: Release; fallback: Release | null }) {
  return (
    <>
      {release.status === "ok" ? (
        release.cards.length ? null : <p className="notice">Новых публикаций нет.</p>
      ) : (
        <p className="notice warn">
          {release.status === "failed" ? "Проверка завершилась с ошибкой." : "Проверка завершилась частично."}
          {fallback ? " Ниже доступен выпуск с предыдущими публикациями." : ""}
          {" "}<a href="#sources">Состояние источников</a>
        </p>
      )}
      {fallback ? <h3 className="fallback-title">Выпуск от {readableDate(fallback.date)}</h3> : null}
      {(fallback || release).cards.map((card) => <PublicationCard key={card.id} card={card} />)}
    </>
  );
}

function Feed({ data, date, loadError }: { data: DigestState | null; date: string; loadError: boolean }) {
  const release = data?.release;
  const issueDate = release?.date || date;
  let contents;
  if (release) {
    contents = <ReleaseCards release={release} fallback={data?.fallback ?? null} />;
  } else if (data) {
    contents = (
      <p className="notice">
        {date ? "За эту дату выпуска пока нет." : "Выпуск ещё не собран. Запустите обновление вручную."}
      </p>
    );
  } else {
    contents = loadError
      ? <p className="notice warn">Выпуск пока недоступен.</p>
      : <p className="notice">Загрузка выпуска…</p>;
  }

  return (
    <section className="feed" id="feed" aria-labelledby="feed-title" tabIndex={-1}>
      <header className="feed-header">
        <div>
          <h2 id="feed-title">{issueDate ? `Выпуск от ${readableDate(issueDate)}` : "Последний выпуск"}</h2>
          {release?.checked_at ? (
            <p className="quiet">Проверено {checkedAt(release.checked_at, data?.timezone)}</p>
          ) : null}
        </div>
        {release ? <p className="count">{materialCount(release.cards.length)}</p> : null}
      </header>
      <div className="cards">{contents}</div>
    </section>
  );
}

function SourceItem({ source, ai = false }: { source: SourceStatus; ai?: boolean }) {
  const [label, tint] = sourceStates[source.status] || ["Проверка не выполнена", ""];
  return (
    <li>
      <div className="source-head">
        <strong>{ai ? "ИИ-выжимка" : sourceName(source.name)}</strong>
        <span className={tint ? `status ${tint}` : "status"}>{ai && source.status === "ok" ? "Доступно" : label}</span>
      </div>
      {source.detail ? <p className="quiet source-detail">{source.detail}</p> : null}
    </li>
  );
}

function Sources({ data }: { data: DigestState | null }) {
  const { release, schedule, mode } = data || {};
  return (
    <section className="panel sources" id="sources" aria-labelledby="sources-title" tabIndex={-1}>
      <h2 id="sources-title">Источники</h2>
      {!release || mode === "demo" ? (
        <p className="quiet explanation">
          {release ? "В деморежиме используются сохранённые данные." : "Статусы появятся после проверки."}
        </p>
      ) : null}
      <ul className="source-list">
        {release?.sources?.map((source) => <SourceItem key={source.name} source={source} />)}
        {release?.ai ? <SourceItem source={release.ai} ai /> : null}
      </ul>
      {schedule ? (
        <div className="schedule quiet">Ежедневно в {schedule.time} · {schedule.timezone}</div>
      ) : null}
    </section>
  );
}

export function DigestDashboard({ initialDate }: { initialDate: string }) {
  const { view, date, chooseDate, startRun, updating, message } = useDigest(initialDate);
  const { data, loadError } = view;

  return (
    <>
      <a className="skip-link" href="#feed">Перейти к выпуску</a>
      <header className="topbar">
        <div className="shell topbar-inner">
          <a className="brand" href="/">
            <span className="brand-mark" aria-hidden="true" />
            <span>Butcher Hero</span>
          </a>
          {data ? (
            <span className={data.mode === "live" ? "mode live" : "mode"}>
              {data.mode === "demo" ? "Деморежим" : "Живой сбор"}
            </span>
          ) : null}
          <button className="update" type="button" aria-disabled={updating} onClick={startRun}>
            {updating ? "Обновление…" : "Обновить выпуск"}
          </button>
        </div>
      </header>
      <main className="shell">
        <div className="intro">
          <h1>Ежедневный дайджест</h1>
          <p>Независимые обзоры, гайды и обсуждения Butcher Hero.</p>
        </div>
        <div className="run-status" role="status" aria-atomic="true">{message}</div>
        <noscript><p className="notice">Включите JavaScript, чтобы открыть выпуск и архив.</p></noscript>
        <div className="dashboard">
          <Archive releases={data?.releases} date={date} chooseDate={chooseDate} />
          <Feed data={data} date={data ? view.selected : date} loadError={loadError} />
          <Sources data={data} />
        </div>
      </main>
    </>
  );
}
