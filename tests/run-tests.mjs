// Автотесты для index.html (симуляция из 10 этапов) — без внешних зависимостей.
// Запуск:  node tests/run-tests.mjs
// Нужны Node 22+ и установленный Chrome или Edge (путь можно задать в CHROME_PATH).
// Скрипт запускает браузер в фоновом (headless) режиме, открывает index.html
// напрямую как file:// и управляет им через Chrome DevTools Protocol.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE_PATH = join(ROOT, "index.html");
const PAGE_URL = pathToFileURL(PAGE_PATH).href;
const STAGE_COUNT = 10;
const STARTUP_TIMEOUT_MS = 15000;
const CALL_TIMEOUT_MS = 15000;

const BROWSER_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
].filter(Boolean);

/* ---------------- Минимальный клиент DevTools Protocol ---------------- */
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.waiters = [];
    ws.addEventListener("message", (event) => this.onMessage(JSON.parse(event.data)));
  }
  onMessage(msg) {
    if (msg.id && this.pending.has(msg.id)) {
      const { ok, fail, timer } = this.pending.get(msg.id);
      clearTimeout(timer);
      this.pending.delete(msg.id);
      if (msg.error) fail(new Error(`${msg.error.message}`));
      else ok(msg.result);
      return;
    }
    this.waiters = this.waiters.filter((w) => {
      if (w.method !== msg.method) return true;
      clearTimeout(w.timer);
      w.ok(msg.params);
      return false;
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error(`Таймаут: ${method}`)), CALL_TIMEOUT_MS);
      this.pending.set(id, { ok, fail, timer });
    });
  }
  waitFor(method) {
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error(`Не дождались события ${method}`)), CALL_TIMEOUT_MS);
      this.waiters.push({ method, ok, timer });
    });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launchBrowser() {
  const exe = BROWSER_CANDIDATES.find((p) => existsSync(p));
  if (!exe) throw new Error("Не найден Chrome/Edge. Укажите путь в переменной CHROME_PATH.");
  const profile = mkdtempSync(join(tmpdir(), "quiz-test-"));
  const proc = spawn(exe, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "about:blank"
  ], { stdio: "ignore" });

  const portFile = join(profile, "DevToolsActivePort");
  const started = Date.now();
  while (!existsSync(portFile)) {
    if (Date.now() - started > STARTUP_TIMEOUT_MS) throw new Error("Браузер не запустился вовремя.");
    await sleep(100);
  }
  await sleep(200);
  const port = readFileSync(portFile, "utf8").split("\n")[0].trim();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((t) => t.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
  const cdp = new Cdp(ws);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");

  const close = () => {
    try { ws.close(); } catch { /* уже закрыт */ }
    proc.kill();
    for (let i = 0; i < 5; i++) {
      try { rmSync(profile, { recursive: true, force: true }); break; } catch { /* файлы ещё заняты */ }
    }
  };
  return { cdp, close, exe };
}

/* ---------------- Помощники для страницы ---------------- */
let cdp;
const requests = [];
const consoleErrors = [];

async function load(url = PAGE_URL) {
  const loaded = cdp.waitFor("Page.loadEventFired");
  await cdp.send("Page.navigate", { url });
  await loaded;
}
async function reload() {
  const loaded = cdp.waitFor("Page.loadEventFired");
  await cdp.send("Page.reload");
  await loaded;
}

/** Выполняет тело функции в странице. Доступны $$(id), click(sel), begin(name), answerAll(pick). */
async function page(body) {
  const expression = `(async () => {
    const $$ = (id) => document.getElementById(id);
    const click = (sel) => document.querySelector(sel).click();
    window.confirm = () => true;
    window.print = () => { window.__printed = (window.__printed || 0) + 1; };
    // Начать тест: имя обязательно
    const begin = (name = "Test Student") => { $$("student-name").value = name; $$("btn-start").click(); };
    const answerAll = (pick) => {
      let guard = 0;
      while (currentScreen === "quiz" && guard++ < 500) {
        const inputs = document.querySelectorAll("#options input");
        inputs[pick(quiz.list[quiz.index], quiz.index, inputs.length)].click();
        $$("btn-next").click();
      }
    };
    ${body}
  })()`;
  const res = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  }
  return res.result.value;
}

/** Чистое состояние: пустое хранилище и свежая загрузка. */
async function fresh() {
  await load();
  await page(`localStorage.clear();`);
  await reload();
}

/* ---------------- Мини-фреймворк ---------------- */
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
function assert(cond, message) { if (!cond) throw new Error(message); }
function eq(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
  }
}

/* ======================= ТЕСТЫ ======================= */

test("Файл автономный: нет внешних скриптов, стилей, шрифтов и CDN", async () => {
  const html = readFileSync(PAGE_PATH, "utf8");
  const external = html.match(/<(script|link|img|iframe)[^>]+(src|href)=["']?(https?:)?\/\//gi) || [];
  eq(external, [], "Найдены внешние ресурсы");
  assert(!/@import|url\(\s*["']?https?:/i.test(html), "В CSS есть внешние url()/@import");
  assert(!/\b(fetch|XMLHttpRequest)\s*\(/.test(html.replace(/\/\/.*$/gm, "")), "Страница делает сетевые запросы");
  assert(!/\.innerHTML\s*=|insertAdjacentHTML|document\.write/.test(html), "Используется небезопасная вставка HTML");
});

test(`Данные: ${STAGE_COUNT} этапов по порядку, у каждого варианта есть последствие`, async () => {
  const r = await page(`
    const problems = [];
    const ok = (v) => typeof v === "string" && v.trim() !== "" && !/[а-яё]/i.test(v);
    QUESTIONS.forEach((q, i) => {
      if (!q.stage.startsWith("Stage " + (i + 1) + " — ")) problems.push(i + 1 + ": stage order");
      ["stage", "age", "situation", "question"].forEach((k) => { if (!ok(q[k])) problems.push(i + 1 + ": " + k); });
      if (q.options.length !== 3) problems.push(i + 1 + ": options != 3");
      q.options.forEach((o, k) => { if (!ok(o.text) || !ok(o.consequence)) problems.push(i + 1 + ": option " + k); });
      if (i < QUESTIONS.length - 1 && !(ok(q.next) && q.next.startsWith("Next stage: "))) problems.push(i + 1 + ": next");
    });
    return { count: QUESTIONS.length, problems, valid: validateQuestions(QUESTIONS),
      final: QUESTIONS[QUESTIONS.length - 1].final === true, message: FINAL_MESSAGE };
  `);
  eq(r.count, STAGE_COUNT, "Количество этапов");
  eq(r.problems, [], "Проблемы в данных");
  eq(r.valid, null, "validateQuestions должна принимать данные");
  eq(r.final, true, "Последний этап — финальный");
  assert(r.message.startsWith("Your experience shows that youth unemployment"), "Final message из файла");
});

test("Проверка данных ловит ошибки (пустой текст, 1 вариант, пустое последствие)", async () => {
  const r = await page(`
    const opt = (t, c) => ({ text: t, consequence: c });
    const base = { stage: "Stage 1 — X", age: "Age 1", situation: "S", question: "Q?", options: [opt("a", "x"), opt("b", "y")] };
    return [
      validateQuestions([]),
      questionError({ ...base, situation: "" }, 1),
      questionError({ ...base, options: [opt("a", "x")] }, 2),
      questionError({ ...base, options: [opt("a", "x"), opt("b", "")] }, 3),
      questionError({ ...base, options: [opt("", "x"), opt("b", "y")] }, 4),
      questionError(base, 5)
    ];`);
  r.slice(0, 5).forEach((msg, i) => assert(typeof msg === "string" && msg.length > 0, `Ошибка №${i + 1} не обнаружена`));
  eq(r[5], null, "Корректный этап отклонён");
});

test("Стартовый экран: только английский, число этапов, нет лишних экранов", async () => {
  await fresh();
  const r = await page(`return {
    lang: document.documentElement.lang,
    title: $$("start-title").textContent,
    count: $$("start-count").textContent,
    visible: ["start","quiz","result","error"].filter((s) => !$$("screen-" + s).hidden),
    notice: $$("storage-notice").hidden,
    switcher: document.querySelectorAll("#lang-group, [data-lang]").length,
    editor: document.querySelectorAll("#screen-editor, #btn-editor").length,
    cyrillic: /[а-яё]/i.test(document.body.innerText)
  };`);
  eq(r.lang, "en", "Язык страницы");
  eq(r.switcher + r.editor, 0, "Нет переключателя языка и редактора своих вопросов");
  eq(r.cyrillic, false, "На странице не должно быть русского текста");
  eq(r.title, "Lack of job opportunities for young people within Izmir", "Заголовок");
  eq(r.count, `Stages: ${STAGE_COUNT}, in order.`, "Счётчик этапов");
  eq(r.visible, ["start"], "Видимые экраны");
  eq(r.notice, true, "Предупреждение о хранилище не должно показываться");
});

test("Этапы идут строго по порядку файла; меняется только порядок вариантов", async () => {
  await fresh();
  const r = await page(`
    const sessions = [];
    let sameStages = true, sameSets = true;
    for (let k = 0; k < 5; k++) {
      showScreen("start");
      begin();
      if (quiz.list.map((q) => q.stage).join("|") !== QUESTIONS.map((q) => q.stage).join("|")) sameStages = false;
      quiz.list.forEach((q, i) => {
        const key = (o) => o.text + "=>" + o.consequence;
        if (q.options.map(key).sort().join("|") !== QUESTIONS[i].options.map(key).sort().join("|")) sameSets = false;
      });
      sessions.push(quiz.list.map((q) => q.options.map((o) => o.text).join("|")).join("#"));
    }
    return { sameStages, sameSets, distinct: new Set(sessions).size };
  `);
  eq(r.sameStages, true, "Порядок этапов как в файле");
  eq(r.sameSets, true, "Варианты и их последствия не перепутаны");
  assert(r.distinct >= 4, `Порядок вариантов меняется между запусками (разных: ${r.distinct} из 5)`);
});

test("Экран этапа: Stage, возраст, ситуация, вопрос; без выбора дальше нельзя", async () => {
  await fresh();
  const r = await page(`
    begin();
    const before = { stage: $$("q-stage").textContent, age: $$("q-age").textContent, situation: $$("q-situation").textContent,
      question: $$("question-text").textContent, progress: $$("progress-text").textContent, disabled: $$("btn-next").disabled,
      consequence: $$("explain-slot").textContent };
    $$("quiz-form").requestSubmit();
    return { before, index: quiz.index, hint: $$("hint").textContent };
  `);
  eq(r.before, { stage: "Stage 1 — Choosing your future", age: "Age 17",
    situation: "You have just finished high school and must choose a university major. You want a stable career, but you are unsure which fields offer the best opportunities in İzmir.",
    question: "What do you choose?", progress: `Stage 1 of ${STAGE_COUNT}`, disabled: true, consequence: "" }, "Экран первого этапа");
  eq(r.index, 0, "Без выбора остаёмся на этапе");
  eq(r.hint, "Please choose an option first.", "Подсказка без выбора");
});

test("Выбор сразу показывает его Consequence (вместо Note) и Next stage, выбор заблокирован", async () => {
  await fresh();
  const r = await page(`
    begin();
    const q = quiz.list[0];
    const ins = document.querySelectorAll("#options input");
    ins[1].click();
    const note = document.querySelector("#explain-slot .explanation");
    const res = {
      label: note.dataset.label, text: note.textContent, expected: q.options[1].consequence,
      next: document.querySelector("#explain-slot .next-stage").textContent,
      locked: [...ins].every((i) => i.disabled), chosen: [...$$("options").children].map((l) => l.classList.contains("is-chosen")),
      marks: document.querySelectorAll("#screen-quiz .pen-tick, #screen-quiz .pen-cross, .is-correct, .is-wrong").length,
      words: /correct|wrong|note/i.test($$("explain-slot").textContent + $$("explain-slot").innerText)
    };
    ins[2].click();
    res.after = quiz.answers[0];
    return res;
  `);
  eq(r.label, "Consequences", "Подпись — Consequences");
  eq(r.text, r.expected, "Показано последствие выбранного варианта");
  eq(r.next, "Next stage: You begin your education and consider how to prepare for the job market.", "Строка Next stage");
  eq(r.locked, true, "Варианты заблокированы");
  eq(r.chosen, [false, true, false], "Отмечен выбранный вариант");
  eq(r.marks, 0, "Нет отметок верно/неверно");
  eq(r.words, false, "Нет слов Correct/Wrong/Note");
  eq(r.after, 1, "Выбор нельзя изменить");
});

test("Последний этап: Final consequences и Final message", async () => {
  await fresh();
  const r = await page(`
    begin();
    answerAll(() => 0);
    showScreen("quiz"); quiz.index = quiz.list.length - 1; renderQuestion(false);
    const q = quiz.list[quiz.index];
    return { label: document.querySelector("#explain-slot .explanation").dataset.label,
      text: document.querySelector("#explain-slot .explanation").textContent, expected: q.options[quiz.answers[quiz.index]].consequence,
      final: document.querySelector("#explain-slot .final-message").textContent, next: !!document.querySelector("#explain-slot .next-stage") };
  `);
  eq(r.label, "Final consequences", "Подпись на последнем этапе");
  eq(r.text, r.expected, "Последствие последнего выбора");
  assert(r.final.startsWith("Your experience shows"), "Final message после последнего выбора");
  eq(r.next, false, "У последнего этапа нет Next stage");
});

test("Клавиатура: стрелки только двигают фокус, пробел выбирает", async () => {
  await fresh();
  await page(`begin(); document.querySelectorAll("#options input")[0].focus();`);
  const key = async (key, code, vk) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, text: key === " " ? " " : undefined });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
  };
  await key("ArrowDown", "ArrowDown", 40);
  const afterArrow = await page(`return { answer: quiz.answers[0], focus: [...document.querySelectorAll("#options input")].indexOf(document.activeElement) };`);
  await key(" ", "Space", 32);
  const afterSpace = await page(`return quiz.answers[0];`);
  eq(afterArrow, { answer: null, focus: 1 }, "Стрелка не выбирает, а двигает фокус");
  eq(afterSpace, 1, "Пробел выбирает вариант");
});

test("Итоги: путь выборов с последствиями по этапам и Final message", async () => {
  await fresh();
  const r = await page(`
    begin("Path Test");
    answerAll((q, i, n) => i % n);
    const items = [...document.querySelectorAll("#review .review-item")];
    return {
      screen: currentScreen, title: $$("result-title").textContent,
      final: $$("final-message").textContent, label: $$("final-message").dataset.label,
      count: items.length,
      first: { stage: items[0].querySelector(".review-stage").textContent, q: items[0].querySelector(".review-q").textContent },
      matches: items.every((li, i) => {
        const q = quiz.list[i], o = q.options[quiz.answers[i]];
        return li.querySelector(".answer-line span").textContent === o.text && li.querySelector(".explanation").textContent === o.consequence;
      }),
      lastLabel: items[items.length - 1].querySelector(".explanation").dataset.label,
      head: document.querySelector("#screen-result .js-fscore").textContent,
      grading: document.querySelectorAll("#score, #answer-map, #btn-filter, .badge").length
    };
  `);
  eq(r.screen, "result", "Экран итогов");
  eq(r.title, "Your path", "Заголовок итогов");
  assert(r.final.startsWith("Your experience shows"), "Final message на экране итогов");
  eq(r.label, "Final message", "Подпись Final message");
  eq(r.count, STAGE_COUNT, "Все этапы в списке");
  eq(r.first, { stage: "Stage 1 — Choosing your future · Age 17", q: "What do you choose?" }, "Первый пункт пути");
  eq(r.matches, true, "Выбор и последствие совпадают по каждому этапу");
  eq(r.lastLabel, "Final consequences", "Подпись последнего этапа");
  eq(r.head, `${STAGE_COUNT} / ${STAGE_COUNT}`, "В шапке — пройденные этапы");
  eq(r.grading, 0, "Нет баллов, листа ответов и фильтра ошибок");
});

test("Прогресс растёт, последняя кнопка — «Finish»", async () => {
  await fresh();
  const r = await page(`
    begin();
    const seen = [];
    for (let i = 0; i < QUESTIONS.length; i++) {
      seen.push($$("progress-percent").textContent);
      document.querySelectorAll("#options input")[0].click();
      if (i === QUESTIONS.length - 1) seen.push($$("btn-next").textContent);
      else $$("btn-next").click();
    }
    return seen;
  `);
  eq(r[0], "0%", "Начальный прогресс");
  const nums = r.slice(0, -1).map((p) => parseInt(p, 10));
  assert(nums.every((n, i) => i === 0 || n > nums[i - 1]), "Прогресс должен расти");
  eq(r.at(-1), "Finish", "Текст последней кнопки");
});

test("Пропуск: этап остаётся без выбора и возвращается после остальных", async () => {
  await fresh();
  const r = await page(`
    begin();
    const skipVisible = !$$("btn-skip").hidden;
    $$("btn-skip").click();
    const after = { index: quiz.index, answer: quiz.answers[0], progress: $$("progress-text").textContent,
      cell: $$("tally").children[0].className };
    for (let i = 1; i < quiz.list.length; i++) {
      document.querySelectorAll("#options input")[0].click();
      $$("btn-next").click();
    }
    return { skipVisible, after, backTo: quiz.index, screen: currentScreen, stage: $$("q-stage").textContent,
      hint: $$("hint").textContent, skipHidden: $$("btn-skip").hidden, nextLabel: $$("btn-next").textContent };
  `);
  eq(r.skipVisible, true, "Кнопка Skip видна");
  eq(r.after.index, 1, "После пропуска — следующий этап");
  eq(r.after.answer, null, "Пропущенный этап без выбора");
  assert(r.after.progress.includes("1 skipped"), "Прогресс показывает пропуск: " + r.after.progress);
  eq(r.after.cell, "is-skipped", "Пропущенный выделен в полоске");
  eq(r.screen, "quiz", "Итог не показывается, пока есть пропущенный");
  eq(r.backTo, 0, "Возврат к пропущенному этапу");
  eq(r.stage, "Stage 1 — Choosing your future", "Показан тот же этап");
  assert(/skipped this stage earlier/.test(r.hint), "Подсказка о пропуске: " + r.hint);
  eq(r.skipHidden, true, "Последний оставшийся пропустить нельзя");
  eq(r.nextLabel, "Finish", "Последний оставшийся — «Finish»");
});

test("«Try again» сбрасывает выборы и начинает с первого этапа", async () => {
  await fresh();
  const r = await page(`
    begin();
    answerAll(() => 0);
    $$("btn-restart").click();
    return { screen: currentScreen, index: quiz.index, answered: quiz.answers.filter((a) => a !== null).length,
      next: $$("btn-next").disabled, progress: $$("progress-text").textContent, stage: $$("q-stage").textContent };
  `);
  eq(r, { screen: "quiz", index: 0, answered: 0, next: true, progress: `Stage 1 of ${STAGE_COUNT}`,
    stage: "Stage 1 — Choosing your future" }, "Состояние после перезапуска");
});

test("Без имени тест не начинается", async () => {
  await fresh();
  const r = await page(`
    const res = [];
    for (const name of ["", "   "]) {
      $$("student-name").value = name;
      $$("btn-start").click();
      res.push({ screen: currentScreen, msg: $$("name-msg").textContent,
        invalid: $$("student-name").getAttribute("aria-invalid"), focus: document.activeElement.id });
    }
    return res;
  `);
  const expected = { screen: "start", msg: "Please write your name at the top of the form before you start.", invalid: "true", focus: "student-name" };
  eq(r, [expected, expected], "Пустое имя и имя из пробелов не пускают в тест");
});

test("Имя показывается в шапке, запоминается и Enter в поле начинает тест", async () => {
  await fresh();
  const r = await page(`
    $$("student-name").value = "  Maria   Ivanova  ";
    $$("student-name").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const onQuiz = { screen: currentScreen, head: document.querySelector("#screen-quiz .js-name").textContent };
    answerAll(() => 0);
    return { onQuiz, onResult: document.querySelector("#screen-result .js-name").textContent,
      stored: localStorage.getItem("izmirQuiz.name"), msg: $$("name-msg").textContent };
  `);
  eq(r.onQuiz, { screen: "quiz", head: "Maria Ivanova" }, "Имя в шапке этапа");
  eq(r.onResult, "Maria Ivanova", "Имя в шапке итогов");
  eq(r.stored, "Maria Ivanova", "Имя сохранено");
  eq(r.msg, "", "Нет сообщения об ошибке");
  await reload();
  eq(await page(`return $$("student-name").value;`), "Maria Ivanova", "Имя подставлено после перезагрузки");
});

test("Итоги: предложение сохранить в PDF и вызов печати с именем в названии", async () => {
  await fresh();
  const r = await page(`
    window.__printed = 0;
    begin("Ann Lee");
    answerAll(() => 0);
    const offerShown = !$$("pdf-offer").hidden;
    const title = document.title;
    let printTitle = "";
    window.print = () => { window.__printed++; printTitle = document.title; };
    $$("btn-pdf-offer").click();
    const afterOffer = { printed: window.__printed, printTitle };
    $$("btn-pdf").click();
    window.dispatchEvent(new Event("afterprint"));
    const restoredTitle = document.title === title;
    $$("btn-pdf-dismiss").click();
    return { offerShown, afterOffer, printedTotal: window.__printed, restoredTitle,
      offerHidden: $$("pdf-offer").hidden, focus: document.activeElement.id };
  `);
  eq(r.offerShown, true, "Предложение сохранить PDF показано после теста");
  eq(r.afterOffer.printed, 1, "Кнопка в предложении открывает печать");
  assert(r.afterOffer.printTitle.includes("Ann Lee"), `Имя в названии файла: ${r.afterOffer.printTitle}`);
  eq(r.printedTotal, 2, "Кнопка «Save as PDF» в итогах тоже открывает печать");
  eq(r.restoredTitle, true, "После печати заголовок вкладки восстановлен");
  eq(r.offerHidden, true, "«No, thanks» скрывает предложение");
  eq(r.focus, "btn-pdf", "Фокус переходит на кнопку «Save as PDF»");
});

test("Печатная версия (PDF): только итоги, белый фон, все этапы, даже в тёмной теме", async () => {
  await fresh();
  await page(`document.documentElement.dataset.theme = "dark"; begin("Print Test"); answerAll((q, i, n) => i % n);`);
  await cdp.send("Emulation.setEmulatedMedia", { media: "print" });
  try {
    const r = await page(`
      const shown = (sel) => [...document.querySelectorAll(sel)].some((n) => getComputedStyle(n).display !== "none");
      return {
        bg: getComputedStyle(document.body).backgroundColor,
        sheetBg: getComputedStyle($$("screen-result")).backgroundColor,
        toolbar: shown(".toolbar"), footer: shown("footer"), offer: shown("#pdf-offer"), buttons: shown("#screen-result .actions"),
        items: [...document.querySelectorAll(".review-item")].filter((li) => getComputedStyle(li).display !== "none").length,
        name: document.querySelector("#screen-result .js-name").textContent,
        final: shown("#final-message")
      };
    `);
    eq(r.bg, "rgb(255, 255, 255)", "Белый фон страницы при печати");
    eq(r.sheetBg, "rgb(255, 255, 255)", "Белый лист при печати");
    eq({ toolbar: r.toolbar, footer: r.footer, offer: r.offer, buttons: r.buttons },
      { toolbar: false, footer: false, offer: false, buttons: false }, "Кнопки и панели скрыты при печати");
    eq(r.items, STAGE_COUNT, "В PDF все этапы");
    eq(r.name, "Print Test", "Имя в шапке PDF");
    eq(r.final, true, "Final message в PDF");
  } finally {
    await cdp.send("Emulation.setEmulatedMedia", { media: "" });
  }
});

test("Тема переключается и сохраняется после перезагрузки", async () => {
  await fresh();
  const before = await page(`return document.documentElement.dataset.theme;`);
  await page(`$$("btn-theme").click();`);
  const after = await page(`return document.documentElement.dataset.theme;`);
  assert(before !== after, "Тема не переключилась");
  await reload();
  eq(await page(`return document.documentElement.dataset.theme;`), after, "Тема после перезагрузки");
  await page(`$$("btn-theme").click();`);
  await reload();
  eq(await page(`return document.documentElement.dataset.theme;`), before, "Обратное переключение после перезагрузки");
});

test("Тёмная тема реально меняет цвета", async () => {
  await fresh();
  const r = await page(`
    // У body плавный переход цвета (0.2 с) — ждём его окончания перед замером
    const settle = () => new Promise((r) => setTimeout(r, 400));
    document.documentElement.dataset.theme = "light";
    await settle();
    const light = getComputedStyle(document.body).backgroundColor;
    document.documentElement.dataset.theme = "dark";
    await settle();
    const dark = getComputedStyle(document.body).backgroundColor;
    return { light, dark };
  `);
  assert(r.light !== r.dark, `Фон одинаковый в обеих темах: ${r.light}`);
});

test("Повреждённые и старые данные в хранилище не ломают страницу", async () => {
  await fresh();
  await page(`localStorage.setItem("izmirQuiz.custom", "{broken"); localStorage.setItem("izmirQuiz.lang", "xx"); localStorage.setItem("izmirQuiz.theme", "purple");`);
  await reload();
  const r = await page(`return { count: $$("start-count").textContent, lang: document.documentElement.lang,
    theme: document.documentElement.dataset.theme, start: !$$("screen-start").hidden };`);
  eq(r.count, `Stages: ${STAGE_COUNT}, in order.`, "Старые ключи игнорируются");
  eq(r.lang, "en", "Старый ключ языка игнорируется");
  assert(["light", "dark"].includes(r.theme), "Неизвестная тема → светлая или тёмная");
  eq(r.start, true, "Стартовый экран показан");
});

test("Сброс сохранённых данных очищает тему, имя и старые ключи", async () => {
  await fresh();
  await page(`localStorage.setItem("izmirQuiz.lang", "ru"); begin("Ann Reset"); showScreen("start");
    localStorage.setItem("izmirQuiz.custom", "[]"); $$("btn-theme").click(); $$("btn-reset").click();`);
  const r = await page(`return { keys: Object.keys(localStorage).filter((k) => k.startsWith("izmirQuiz")),
    name: $$("student-name").value, screen: currentScreen };`);
  eq(r, { keys: [], name: "", screen: "start" }, "Состояние после сброса");
  await reload();
  eq(await page(`return $$("student-name").value;`), "", "После перезагрузки");
});

test("Без хранилища страница работает и показывает предупреждение", async () => {
  const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `Object.defineProperty(window, "localStorage", { get() { throw new DOMException("blocked", "SecurityError"); } });`
  });
  try {
    await load();
    const r = await page(`
      const notice = !$$("storage-notice").hidden;
      $$("btn-theme").click();
      begin();
      answerAll(() => 0);
      return { notice, screen: currentScreen, items: document.querySelectorAll(".review-item").length };
    `);
    eq(r.notice, true, "Предупреждение должно быть видно");
    eq({ screen: r.screen, items: r.items }, { screen: "result", items: STAGE_COUNT }, "Симуляция проходится и без хранилища");
  } finally {
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
});

test("Клавиатура: Enter переходит к следующему этапу, фокус на вопросе", async () => {
  await fresh();
  await page(`begin(); document.querySelectorAll("#options input")[1].focus();`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", text: " " });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space" });
  const selected = await page(`return quiz.answers[0];`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  const r = await page(`return { index: quiz.index, focus: document.activeElement.id };`);
  eq(selected, 1, "Пробел выбирает вариант");
  eq(r, { index: 1, focus: "question-text" }, "Enter переходит к следующему этапу");
});

test("Мобильный экран 375 px: нет горизонтальной прокрутки", async () => {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
  try {
    await fresh();
    const r = await page(`
      const overflow = () => document.documentElement.scrollWidth > document.documentElement.clientWidth;
      const res = { start: overflow() };
      begin(); document.querySelectorAll("#options input")[0].click(); res.quiz = overflow();
      answerAll(() => 0); res.result = overflow();
      return res;
    `);
    eq(r, { start: false, quiz: false, result: false }, "Горизонтальная прокрутка на экранах");
  } finally {
    await cdp.send("Emulation.clearDeviceMetricsOverride");
  }
});

test("Нет ошибок в консоли и сетевых запросов за пределы файла", async () => {
  const external = requests.filter((u) => !u.startsWith("file:") && !u.startsWith("data:") && u !== "about:blank");
  eq(external, [], "Внешние сетевые запросы");
  eq(consoleErrors, [], "Ошибки в консоли");
});

/* ======================= ЗАПУСК ======================= */
async function main() {
  const browser = await launchBrowser();
  cdp = browser.cdp;
  const origSend = cdp.onMessage.bind(cdp);
  cdp.onMessage = (msg) => {
    if (msg.method === "Network.requestWillBeSent") requests.push(msg.params.request.url);
    if (msg.method === "Runtime.exceptionThrown") consoleErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") consoleErrors.push(msg.params.args.map((a) => a.value).join(" "));
    origSend(msg);
  };

  console.log(`Браузер: ${browser.exe}`);
  console.log(`Страница: ${PAGE_URL}\n`);
  await load();

  let passed = 0;
  const failures = [];
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`  ✓ ${t.name}`);
    } catch (err) {
      failures.push(t.name);
      console.log(`  ✗ ${t.name}\n      ${err.message}`);
    }
  }
  browser.close();
  console.log(`\nИтог: ${passed} из ${tests.length} пройдено${failures.length ? `, ошибок: ${failures.length}` : ""}.`);
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((err) => {
  console.error("Тесты не запустились:", err.message);
  process.exitCode = 2;
});
