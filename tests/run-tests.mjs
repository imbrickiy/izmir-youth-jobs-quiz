// Автотесты для index.html — без внешних зависимостей.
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
const BUILTIN_COUNT = 22;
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

/** Выполняет тело функции в странице. Доступны $$(id), click(sel), begin(name), answerAll(pick), addCustom(...). */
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
    const addCustom = (q, opts, correct, expl = "") => {
      $$("f-question").value = q;
      const rows = () => [...$$("f-options").children];
      while (rows().length < opts.length) $$("btn-add-option").click();
      rows().forEach((r, i) => { r.children[1].value = opts[i] || ""; r.children[0].checked = i === correct; });
      $$("f-explanation").value = expl;
      click("#editor-form button[type=submit]");
      return $$("f-msg").textContent;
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

test("Данные: 22 вопроса, только английский текст, правильный индекс в диапазоне", async () => {
  const r = await page(`
    const problems = [];
    const both = (v) => typeof v === "string" && v.trim() !== "" && !/[а-яё]/i.test(v);
    QUESTIONS.forEach((q, i) => {
      if (!both(q.question)) problems.push(i + 1 + ": question");
      if (!both(q.explanation)) problems.push(i + 1 + ": explanation");
      if (q.options.length < 2) problems.push(i + 1 + ": options < 2");
      q.options.forEach((o, k) => { if (!both(o)) problems.push(i + 1 + ": option " + k); });
      if (!(Number.isInteger(q.correctAnswer) && q.correctAnswer >= 0 && q.correctAnswer < q.options.length)) problems.push(i + 1 + ": correctAnswer");
      const texts = q.options.map((o) => tr(o));
      if (new Set(texts).size !== texts.length) problems.push(i + 1 + ": одинаковые варианты");
    });
    return { count: QUESTIONS.length, problems, valid: validateQuestions(QUESTIONS) };
  `);
  eq(r.count, BUILTIN_COUNT, "Количество вопросов");
  eq(r.problems, [], "Проблемы в данных");
  eq(r.valid, null, "validateQuestions должна принимать данные");
});

test("Проверка данных ловит ошибки (пустой текст, 1 вариант, неверный индекс)", async () => {
  const r = await page(`return [
    validateQuestions([]),
    questionError({ question: "", options: ["a","b"], correctAnswer: 0 }, 1),
    questionError({ question: "q", options: ["a"], correctAnswer: 0 }, 2),
    questionError({ question: "q", options: ["a",""], correctAnswer: 0 }, 3),
    questionError({ question: "q", options: ["a","b"], correctAnswer: 2 }, 4),
    questionError({ question: "q", options: ["a","b"], correctAnswer: 1.5 }, 5),
    questionError({ question: "q", options: ["a","b"], correctAnswer: 1 }, 6)
  ];`);
  r.slice(0, 6).forEach((msg, i) => assert(typeof msg === "string" && msg.length > 0, `Ошибка №${i + 1} не обнаружена`));
  eq(r[6], null, "Корректный вопрос отклонён");
});

test("Стартовый экран: только английский, нет переключателя языка", async () => {
  await fresh();
  const r = await page(`return {
    lang: document.documentElement.lang,
    title: $$("start-title").textContent,
    count: $$("start-count").textContent,
    visible: ["start","quiz","result","editor","error"].filter((s) => !$$("screen-" + s).hidden),
    notice: $$("storage-notice").hidden,
    switcher: document.querySelectorAll("#lang-group, [data-lang]").length,
    cyrillic: /[а-яё]/i.test(document.body.innerText)
  };`);
  eq(r.lang, "en", "Язык страницы");
  eq(r.switcher, 0, "Переключателя языка быть не должно");
  eq(r.cyrillic, false, "На странице не должно быть русского текста");
  eq(r.title, "Lack of job opportunities for young people within Izmir", "Заголовок");
  eq(r.count, "Questions: 22", "Счётчик вопросов");
  eq(r.visible, ["start"], "Видимые экраны");
  eq(r.notice, true, "Предупреждение о хранилище не должно показываться");
});

test("Нельзя перейти дальше без выбора ответа", async () => {
  await fresh();
  const r = await page(`
    begin();
    const disabled = $$("btn-next").disabled;
    $$("quiz-form").requestSubmit();
    return { disabled, index: quiz.index, hint: $$("hint").textContent, progress: $$("progress-text").textContent };
  `);
  eq(r.disabled, true, "Кнопка «Далее» должна быть неактивна");
  eq(r.index, 0, "Тест не должен перейти к следующему вопросу");
  eq(r.hint, "Please choose an answer first.", "Подсказка");
  eq(r.progress, "Question 1 of 22", "Прогресс");
});

test("Правильный ответ не раскрывается до конца теста", async () => {
  await fresh();
  const r = await page(`
    begin();
    const text = $$("screen-quiz").textContent;
    return { leaks: /correct|верно|explanation|пояснен/i.test(text.replace("Choose one answer.", "")), review: $$("review").children.length };
  `);
  eq(r.leaks, false, "На экране вопроса видны правильный ответ или пояснение");
  eq(r.review, 0, "Разбор не должен существовать до завершения");
});

test("Верный ответ: сразу отмечен «верно», варианты заблокированы, есть пояснение", async () => {
  await fresh();
  const r = await page(`
    begin();
    const q = quiz.list[0];
    const ins = document.querySelectorAll("#options input");
    ins[q.correctAnswer].click();
    const labels = [...$$("options").children];
    return {
      locked: [...ins].every((i) => i.disabled),
      chosenOk: labels[q.correctAnswer].classList.contains("is-correct"),
      wrongMarks: document.querySelectorAll("#options .is-wrong").length,
      feedback: $$("feedback").textContent, feedbackOk: $$("feedback").classList.contains("is-ok"),
      explanation: $$("explain-slot").textContent.includes(tr(q.explanation)),
      next: $$("btn-next").disabled, focus: document.activeElement.id
    };
  `);
  eq(r.locked, true, "Все варианты должны быть заблокированы");
  eq(r.chosenOk, true, "Выбранный вариант отмечен как верный");
  eq(r.wrongMarks, 0, "Не должно быть отметок «неверно»");
  assert(r.feedbackOk && r.feedback.includes("Correct"), `Сообщение «Correct»: ${r.feedback}`);
  eq(r.explanation, true, "Пояснение показано после ответа");
  eq(r.next, false, "Кнопка «Далее» активна");
  eq(r.focus, "btn-next", "Фокус на кнопке «Далее»");
});

test("Неверный ответ: отмечен ошибкой, показан правильный, выбрать заново нельзя", async () => {
  await fresh();
  const r = await page(`
    begin();
    const q = quiz.list[0];
    const wrong = (q.correctAnswer + 1) % q.options.length;
    const ins = document.querySelectorAll("#options input");
    ins[wrong].click();
    // попытка выбрать другой вариант (в том числе программно, в обход disabled)
    ins[q.correctAnswer].click();
    onSelect({ target: ins[q.correctAnswer] });
    const labels = [...$$("options").children];
    return {
      stored: quiz.answers[0], wrong,
      wrongMarked: labels[wrong].classList.contains("is-wrong"),
      rightRevealed: labels[q.correctAnswer].classList.contains("is-correct"),
      rightNotChosen: !labels[q.correctAnswer].classList.contains("is-chosen"),
      feedback: $$("feedback").textContent, feedbackBad: $$("feedback").classList.contains("is-bad"),
      rightText: tr(q.options[q.correctAnswer])
    };
  `);
  eq(r.stored, r.wrong, "Ответ не должен меняться после выбора");
  eq(r.wrongMarked, true, "Неверный выбор отмечен");
  eq(r.rightRevealed, true, "Правильный вариант показан");
  eq(r.rightNotChosen, true, "Правильный вариант не стал выбранным");
  assert(r.feedbackBad && r.feedback.includes(r.rightText), `Сообщение с правильным ответом: ${r.feedback}`);
});

test("Клавиатура: стрелки только двигают фокус, пробел засчитывает ответ", async () => {
  await fresh();
  await page(`begin(); document.querySelectorAll("#options input")[0].focus();`);
  const key = async (key, code, vk) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, text: key === " " ? " " : undefined });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk });
  };
  await key("ArrowDown", "ArrowDown", 40);
  const afterArrow = await page(`return { answer: quiz.answers[0], focusValue: document.activeElement.value,
    locked: [...document.querySelectorAll("#options input")].some((i) => i.disabled) };`);
  await key(" ", "Space", 32);
  const afterSpace = await page(`return { answer: quiz.answers[0], locked: [...document.querySelectorAll("#options input")].every((i) => i.disabled) };`);
  eq(afterArrow, { answer: null, focusValue: "1", locked: false }, "После стрелки ответ не засчитан, фокус на варианте B");
  eq(afterSpace, { answer: 1, locked: true }, "Пробел засчитывает вариант B и блокирует вопрос");
});

test("Итог: лист ответов с отметками и фильтр «только ошибки»", async () => {
  await fresh();
  const r = await page(`
    begin();
    answerAll((q, i, n) => i % 4 === 0 ? (q.correctAnswer + 1) % n : q.correctAnswer);
    const cells = [...document.querySelectorAll("#answer-map .map-cell")];
    const res = { cells: cells.length, bad: cells.filter((c) => c.classList.contains("is-bad")).map((c) => c.textContent.trim()),
      filterShown: !$$("btn-filter").hidden };
    $$("btn-filter").click();
    const visible = [...document.querySelectorAll(".review-item")].filter((li) => li.offsetParent !== null);
    res.visibleAfterFilter = visible.length;
    res.visibleAllBad = visible.every((li) => li.classList.contains("is-bad"));
    $$("btn-filter").click();
    res.visibleAfterReset = [...document.querySelectorAll(".review-item")].filter((li) => li.offsetParent !== null).length;
    return res;
  `);
  eq(r.cells, 22, "Клеток в листе ответов");
  eq(r.bad, ["1", "5", "9", "13", "17", "21"], "Клетки с ошибками");
  eq(r.filterShown, true, "Кнопка фильтра видна при ошибках");
  eq(r.visibleAfterFilter, 6, "С фильтром видны только ошибки");
  eq(r.visibleAllBad, true, "Видимые пункты — только ошибки");
  eq(r.visibleAfterReset, 22, "Без фильтра видны все пункты");
});

test("Прогресс растёт, последняя кнопка — «Finish quiz»", async () => {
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
  assert(nums.every((n, i) => i === 0 || n >= nums[i - 1]), "Прогресс не должен уменьшаться");
  eq(r.at(-1), "Finish quiz", "Текст последней кнопки");
});

test("Все ответы верные → 22 из 22, все отмечены «Correct»", async () => {
  await fresh();
  const r = await page(`
    begin();
    answerAll((q) => q.correctAnswer);
    return { screen: currentScreen, score: $$("score").textContent,
      ok: document.querySelectorAll(".review-item.is-ok").length, note: $$("score-note").textContent };
  `);
  eq(r.screen, "result", "Экран результата");
  eq(r.score, "22 of 22", "Счёт");
  eq(r.ok, 22, "Верных в разборе");
  assert(r.note.includes("Excellent"), "Сообщение об отличном результате");
});

test("Все ответы неверные → 0 из 22, показаны правильный ответ и пояснение", async () => {
  await fresh();
  const r = await page(`
    begin();
    answerAll((q, i, n) => (q.correctAnswer + 1) % n);
    const items = [...document.querySelectorAll(".review-item")];
    return { score: $$("score").textContent, bad: document.querySelectorAll(".review-item.is-bad").length,
      allHaveRight: items.every((li, i) => li.textContent.includes("Correct answer: " + tr(quiz.list[i].options[quiz.list[i].correctAnswer]))),
      allHaveExpl: items.every((li) => !!li.querySelector(".explanation")) };
  `);
  eq(r.score, "0 of 22", "Счёт");
  eq(r.bad, 22, "Ошибок в разборе");
  eq(r.allHaveRight, true, "В каждом пункте разбора есть правильный ответ");
  eq(r.allHaveExpl, true, "В каждом пункте разбора есть пояснение");
});

test("«Try again» сбрасывает ответы и начинает с первого вопроса", async () => {
  await fresh();
  const r = await page(`
    begin();
    answerAll(() => 0);
    $$("btn-restart").click();
    return { screen: currentScreen, index: quiz.index, answered: quiz.answers.filter((a) => a !== null).length,
      next: $$("btn-next").disabled, progress: $$("progress-text").textContent };
  `);
  eq(r, { screen: "quiz", index: 0, answered: 0, next: true, progress: "Question 1 of 22" }, "Состояние после перезапуска");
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
    answerAll((q) => q.correctAnswer);
    return { onQuiz, onResult: document.querySelector("#screen-result .js-name").textContent,
      stored: localStorage.getItem("izmirQuiz.name"), msg: $$("name-msg").textContent };
  `);
  eq(r.onQuiz, { screen: "quiz", head: "Maria Ivanova" }, "Имя в шапке листа с вопросом");
  eq(r.onResult, "Maria Ivanova", "Имя в шапке итогов");
  eq(r.stored, "Maria Ivanova", "Имя сохранено");
  eq(r.msg, "", "Нет сообщения об ошибке");
  await reload();
  eq(await page(`return $$("student-name").value;`), "Maria Ivanova", "Имя подставлено после перезагрузки");
});

test("Вопросы перемешиваются при каждом новом запуске", async () => {
  await fresh();
  const r = await page(`
    const orders = [];
    for (let k = 0; k < 4; k++) {
      showScreen("start");
      begin();
      orders.push(quiz.list.map((q) => QUESTIONS.findIndex((x) => x.question === q.question)));
    }
    const sorted = (a) => a.slice().sort((x, y) => x - y).join(",");
    const all = QUESTIONS.map((_, i) => i).join(",");
    return {
      sameSet: orders.every((o) => sorted(o) === all),
      distinct: new Set(orders.map((o) => o.join(","))).size,
      notOriginal: orders.some((o) => o.join(",") !== all)
    };
  `);
  eq(r.sameSet, true, "В каждом запуске все 22 вопроса без повторов");
  assert(r.distinct >= 3, `Порядок должен меняться между запусками (разных порядков: ${r.distinct} из 4)`);
  eq(r.notOriginal, true, "Порядок не совпадает с исходным");
});

test("Варианты ответа перемешиваются, правильный ответ остаётся тем же", async () => {
  await fresh();
  const r = await page(`
    const original = (q) => QUESTIONS.find((x) => x.question === q.question);
    const sessions = [];
    let mismatches = 0, badSets = 0;
    for (let k = 0; k < 4; k++) {
      showScreen("start");
      begin();
      quiz.list.forEach((q) => {
        const o = original(q);
        if (tr(q.options[q.correctAnswer]) !== tr(o.options[o.correctAnswer])) mismatches++;
        if (q.options.slice().sort().join("|") !== o.options.slice().sort().join("|")) badSets++;
      });
      // порядок вариантов каждого вопроса, в порядке исходного списка
      sessions.push(QUESTIONS.map((o) => quiz.list.find((q) => q.question === o.question).options.join("|")).join("#"));
    }
    const moved = QUESTIONS.filter((o, i) => sessions.some(() => true) &&
      [...Array(4).keys()].some((k) => sessions[k].split("#")[i] !== o.options.join("|"))).length;
    // ответ по исходному правильному тексту засчитывается
    showScreen("start"); begin();
    answerAll((q) => q.options.indexOf(original(q).options[original(q).correctAnswer]));
    return { mismatches, badSets, distinctSessions: new Set(sessions).size, moved, score: $$("score").textContent };
  `);
  eq(r.mismatches, 0, "Правильный вариант после перемешивания тот же");
  eq(r.badSets, 0, "Набор вариантов не меняется");
  assert(r.distinctSessions >= 3, `Порядок вариантов меняется между запусками (разных: ${r.distinctSessions} из 4)`);
  assert(r.moved >= 18, `Варианты переставляются почти во всех вопросах (${r.moved} из 22)`);
  eq(r.score, "22 of 22", "Ответы по исходному правильному тексту засчитываются");
});

test("«Try again» тоже перемешивает вопросы", async () => {
  await fresh();
  const r = await page(`
    begin();
    const first = quiz.list.map((q) => q.question).join("|");
    let changed = false;
    for (let k = 0; k < 3 && !changed; k++) {
      answerAll(() => 0);
      $$("btn-restart").click();
      changed = quiz.list.map((q) => q.question).join("|") !== first;
    }
    return changed;
  `);
  eq(r, true, "После «Try again» порядок вопросов другой");
});

test("Итоги: предложение сохранить в PDF и вызов печати с именем в названии", async () => {
  await fresh();
  const r = await page(`
    window.__printed = 0;
    begin("Ann Lee");
    answerAll((q, i, n) => i === 0 ? (q.correctAnswer + 1) % n : q.correctAnswer);
    const offerShown = !$$("pdf-offer").hidden;
    $$("btn-filter").click();               // включён фильтр «только ошибки»
    const title = document.title;
    let printTitle = "";
    window.print = () => { window.__printed++; printTitle = document.title; };
    $$("btn-pdf-offer").click();
    const afterOffer = { printed: window.__printed, printTitle, filterOff: !$$("review").classList.contains("only-bad") };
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
  eq(r.afterOffer.filterOff, true, "В PDF попадают все ответы, фильтр снят");
  eq(r.printedTotal, 2, "Кнопка «Save as PDF» в итогах тоже открывает печать");
  eq(r.restoredTitle, true, "После печати заголовок вкладки восстановлен");
  eq(r.offerHidden, true, "«No, thanks» скрывает предложение");
  eq(r.focus, "btn-pdf", "Фокус переходит на кнопку «Save as PDF»");
});

test("Печатная версия (PDF): только итоги, белый фон, все ответы, даже в тёмной теме", async () => {
  await fresh();
  await page(`document.documentElement.dataset.theme = "dark"; begin("Print Test");
    answerAll((q, i, n) => i % 3 === 0 ? (q.correctAnswer + 1) % n : q.correctAnswer); $$("btn-filter").click();`);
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
        map: document.querySelectorAll("#answer-map .map-cell").length
      };
    `);
    eq(r.bg, "rgb(255, 255, 255)", "Белый фон страницы при печати");
    eq(r.sheetBg, "rgb(255, 255, 255)", "Белый лист при печати");
    eq({ toolbar: r.toolbar, footer: r.footer, offer: r.offer, buttons: r.buttons },
      { toolbar: false, footer: false, offer: false, buttons: false }, "Кнопки и панели скрыты при печати");
    eq(r.items, 22, "В PDF все 22 пункта разбора, несмотря на фильтр");
    eq(r.name, "Print Test", "Имя в шапке PDF");
    eq(r.map, 22, "Лист ответов в PDF");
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

test("Форма своих вопросов проверяет ввод", async () => {
  await fresh();
  const r = await page(`
    $$("btn-editor").click();
    return [
      addCustom("", ["a", "b"], 0),
      addCustom("Q?", ["a", ""], 0),
      addCustom("Q?", ["a", "b"], -1),
      JSON.parse(localStorage.getItem("izmirQuiz.custom") || "[]").length
    ];
  `);
  eq(r, ["Enter the question text.", "Fill in at least two answer options.", "Mark the correct answer.", 0],
    "Сообщения валидации и пустое хранилище");
});

test("Свой вопрос сохраняется, переживает перезагрузку и попадает в тест", async () => {
  await fresh();
  const saved = await page(`$$("btn-editor").click(); return addCustom("My own question?", ["Alpha", "Beta", "Gamma", "Delta"], 3, "Because.");`);
  eq(saved, "Question saved.", "Сообщение о сохранении");
  await reload();
  const r = await page(`
    const count = $$("start-count").textContent;
    begin();
    answerAll((q) => q.correctAnswer);
    const own = [...document.querySelectorAll(".review-item")].find((li) => li.textContent.includes("My own question?"));
    return { count, score: $$("score").textContent, last: own ? own.textContent : "", own: !!(own && own.querySelector(".badge.own")) };
  `);
  eq(r.count, "Questions: 23 (including 1 of your own)", "Счётчик со своими вопросами");
  eq(r.score, "23 of 23", "Свой вопрос входит в счёт");
  assert(r.last.includes("My own question?") && r.last.includes("Delta") && r.last.includes("Because."), "Свой вопрос в разборе");
  assert(r.own, "Метка «My question»");
});

test("Удаление одного вопроса сохраняется после перезагрузки", async () => {
  await fresh();
  await page(`$$("btn-editor").click(); addCustom("First?", ["a","b"], 0); addCustom("Second?", ["a","b"], 1);`);
  const msg = await page(`document.querySelector("#custom-list .btn-danger").click(); return $$("list-msg").textContent;`);
  eq(msg, "Question deleted.", "Сообщение об удалении");
  await reload();
  const r = await page(`$$("btn-editor").click(); return { stored: JSON.parse(localStorage.getItem("izmirQuiz.custom")).map((q) => q.question), items: $$("custom-list").textContent };`);
  eq(r.stored, ["Second?"], "В хранилище остался только второй вопрос");
  assert(r.items.includes("Second?") && !r.items.includes("First?"), "Список после перезагрузки");
});

test("«Delete all» удаляет все свои вопросы навсегда", async () => {
  await fresh();
  await page(`$$("btn-editor").click(); addCustom("A?", ["a","b"], 0); addCustom("B?", ["a","b"], 0);`);
  const r1 = await page(`const shown = !$$("btn-delete-all").hidden; $$("btn-delete-all").click();
    return { shown, msg: $$("list-msg").textContent, hidden: $$("btn-delete-all").hidden };`);
  eq(r1, { shown: true, msg: "All your questions have been deleted.", hidden: true }, "Удаление всех");
  await reload();
  eq(await page(`return [localStorage.getItem("izmirQuiz.custom"), $$("start-count").textContent];`),
    ["[]", "Questions: 22"], "После перезагрузки вопросов нет");
});

test("Отмена в окне подтверждения ничего не удаляет", async () => {
  await fresh();
  const r = await page(`
    $$("btn-editor").click(); addCustom("Keep me?", ["a","b"], 0);
    window.confirm = () => false;
    document.querySelector("#custom-list .btn-danger").click();
    $$("btn-delete-all").click();
    return JSON.parse(localStorage.getItem("izmirQuiz.custom")).length;
  `);
  eq(r, 1, "Вопрос не должен удаляться при отмене");
});

test("Экспорт и импорт JSON; некорректный JSON отклоняется", async () => {
  await fresh();
  const r = await page(`
    $$("btn-editor").click();
    addCustom("Export me?", ["x","y"], 1, "Why");
    $$("btn-export").click();
    const json = $$("json-box").value;
    $$("btn-import").click();
    const afterImport = [$$("json-msg").textContent, JSON.parse(localStorage.getItem("izmirQuiz.custom")).length];
    $$("json-box").value = "{ not json";
    $$("btn-import").click();
    const bad1 = $$("json-msg").textContent;
    $$("json-box").value = JSON.stringify([{ question: "Q", options: ["only one"], correctAnswer: 0 }]);
    $$("btn-import").click();
    const bad2 = $$("json-msg").textContent;
    return { parsed: JSON.parse(json), afterImport, bad1, bad2, total: JSON.parse(localStorage.getItem("izmirQuiz.custom")).length };
  `);
  eq(r.parsed, [{ question: "Export me?", options: ["x", "y"], correctAnswer: 1, explanation: "Why" }], "Экспортированный JSON");
  eq(r.afterImport, ["Imported questions: 1.", 2], "Импорт");
  eq(r.bad1, "Could not import: the text is not a valid list of questions.", "Ошибка разбора JSON");
  eq(r.bad2, r.bad1, "Ошибка для вопроса с одним вариантом");
  eq(r.total, 2, "Некорректный импорт не должен ничего добавить");
});

test("Повреждённые данные в хранилище не ломают страницу", async () => {
  await fresh();
  await page(`localStorage.setItem("izmirQuiz.custom", "{broken"); localStorage.setItem("izmirQuiz.lang", "xx"); localStorage.setItem("izmirQuiz.theme", "purple");`);
  await reload();
  const r = await page(`return { count: $$("start-count").textContent, lang: document.documentElement.lang,
    theme: document.documentElement.dataset.theme, start: !$$("screen-start").hidden };`);
  eq(r.count, "Questions: 22", "Повреждённые вопросы игнорируются");
  eq(r.lang, "en", "Старый ключ языка игнорируется");
  assert(["light", "dark"].includes(r.theme), "Неизвестная тема → светлая или тёмная");
  eq(r.start, true, "Стартовый экран показан");
});

test("Текст из своих вопросов выводится как текст (нет внедрения HTML)", async () => {
  await fresh();
  const r = await page(`
    window.__xss = false;
    $$("btn-editor").click();
    addCustom('<img src=x onerror="window.__xss=true">', ['<b>bold</b>', "plain"], 0, "<script>window.__xss=true<\/script>");
    $$("btn-editor-back").click();
    begin();
    answerAll((q) => q.correctAnswer);
    await new Promise((r) => setTimeout(r, 200));
    return { xss: window.__xss, imgs: document.querySelectorAll("#review img, #custom-list img").length,
      bold: document.querySelectorAll("#review b").length,
      shown: document.querySelector(".review-item .badge.own").closest(".review-item").querySelector(".review-q").textContent };
  `);
  eq(r.xss, false, "Код из данных выполнился");
  eq(r.imgs + r.bold, 0, "HTML из данных превратился в элементы");
  assert(r.shown.includes("<img src=x"), "Текст должен показываться как есть");
});

test("Сброс сохранённых данных очищает тему, имя и вопросы", async () => {
  await fresh();
  await page(`localStorage.setItem("izmirQuiz.lang", "ru"); begin("Ann Reset"); showScreen("start");
    $$("btn-theme").click(); $$("btn-editor").click(); addCustom("Q?", ["a","b"], 0); $$("btn-reset").click();`);
  const r = await page(`return { keys: Object.keys(localStorage).filter((k) => k.startsWith("izmirQuiz")),
    name: $$("student-name").value, count: $$("start-count").textContent, screen: currentScreen };`);
  eq(r, { keys: [], name: "", count: "Questions: 22", screen: "start" }, "Состояние после сброса");
  await reload();
  eq(await page(`return [$$("student-name").value, $$("start-count").textContent];`), ["", "Questions: 22"], "После перезагрузки");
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
      $$("btn-editor").click();
      const msg = addCustom("Q?", ["a","b"], 0);
      $$("btn-editor-back").click();
      begin();
      answerAll((q) => q.correctAnswer);
      return { notice, msg, score: $$("score").textContent };
    `);
    eq(r.notice, true, "Предупреждение должно быть видно");
    assert(r.msg.startsWith("Could not save"), "Сообщение о невозможности сохранить");
    eq(r.score, "23 of 23", "Тест проходится и без хранилища");
  } finally {
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
});

test("Клавиатура: Enter отправляет ответ, фокус переходит на вопрос", async () => {
  await fresh();
  await page(`begin(); document.querySelectorAll("#options input")[1].focus();`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", text: " " });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space" });
  const selected = await page(`return quiz.answers[0];`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  const r = await page(`return { index: quiz.index, focus: document.activeElement.id };`);
  eq(selected, 1, "Пробел выбирает вариант");
  eq(r, { index: 1, focus: "question-text" }, "Enter переходит к следующему вопросу");
});

test("Мобильный экран 375 px: нет горизонтальной прокрутки", async () => {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
  try {
    await fresh();
    const r = await page(`
      const overflow = () => document.documentElement.scrollWidth > document.documentElement.clientWidth;
      const res = { start: overflow() };
      begin(); res.quiz = overflow();
      answerAll(() => 0); res.result = overflow();
      $$("btn-result-editor").click(); res.editor = overflow();
      return res;
    `);
    eq(r, { start: false, quiz: false, result: false, editor: false }, "Горизонтальная прокрутка на экранах");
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
