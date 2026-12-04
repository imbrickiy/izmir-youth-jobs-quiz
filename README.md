# Quiz: Lack of job opportunities for young people within Izmir

Interactive quiz based on a school research project about youth unemployment in Izmir.
Тест по школьному исследовательскому проекту о безработице среди молодёжи в Измире.

**Open the quiz / Открыть тест:** https://imbrickiy.github.io/izmir-youth-jobs-quiz/

- English (original language) and Russian, switchable on the page.
- Light and dark themes.
- Add your own questions (saved in your browser), export/import them as JSON.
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
