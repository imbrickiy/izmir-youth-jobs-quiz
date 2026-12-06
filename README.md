# Quiz: Lack of job opportunities for young people within Izmir

Interactive quiz based on a school research project about youth unemployment in Izmir.
Тест по школьному исследовательскому проекту о безработице среди молодёжи в Измире.

**Open the quiz / Открыть тест:** https://imbrickiy.github.io/izmir-youth-jobs-quiz/

- Styled as a paper exam sheet on a blue desk; English (original language) only.
- Write your name on the form before starting; it appears in the sheet header.
- Questions and answer options are shuffled every session; each answer is graded at once and locked.
- "Skip — answer later": skipped questions come back after the rest; the result appears once all are answered.
- Results: answer sheet of right/wrong marks, full review, and "Save as PDF".
- 20 questions: the career simulation, survey results, views of residents, businesses and the government, causes and forecasts.
- Light and dark themes.
- One self-contained `index.html`: no server, libraries or network requests.

## Run locally / Запуск

Open `index.html` in a browser. / Откройте `index.html` в браузере.

## Tests / Тесты

Requires Node 22+ and Chrome or Edge (set `CHROME_PATH` if needed):

```
node tests/run-tests.mjs
```

## Editing questions / Редактирование вопросов

See the comment at the top of `index.html` and the `QUESTIONS` array.
См. комментарий в начале `index.html` и массив `QUESTIONS`.
