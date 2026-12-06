# Quiz: Lack of job opportunities for young people within Izmir

Interactive quiz based on a school research project about youth unemployment in Izmir.
Тест по школьному исследовательскому проекту о безработице среди молодёжи в Измире.

**Open the quiz / Открыть тест:** https://imbrickiy.github.io/izmir-youth-jobs-quiz/

- Styled as a paper exam sheet on a blue desk; English (original language) only.
- Write your name on the form before starting; it appears in the sheet header.
- The team's career simulation: 10 stages (age 17 to 22) in the order of the source, word for word.
- No right or wrong answers: the options are shuffled, and the consequence of your choice appears at once; the choice is locked.
- "Skip — decide later": skipped stages come back after the rest.
- Results: your path with every choice and its consequence, the final message, and "Save as PDF".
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
