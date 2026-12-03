![Кнопка микрофона в панели чата и готовая расшифровка над ней](preview.svg)

## Что добавляет плагин

Кнопку микрофона в панели чата DeepSeek Harness, между выбором модели и
«Отправить»: запись, «Стоп» — и распознанный текст оказывается в поле ввода.
Тот же пакет даёт три инструмента агента для локальных аудио- и видеофайлов —
`vibeforma_capabilities`, `vibeforma_transcribe_file`, `vibeforma_job_status` —
два инструмента с записью файлов на диск — `vibeforma_transcribe_folder` для
целой папки за один запуск и `vibeforma_write_subtitles` для `.srt`/`.vtt`
рядом с видео — и мастер установки на машину, где приложения ещё нет.

Всё происходит на этой машине: звук, расшифровки и токен API никуда не уходят.
Только Windows — пакет объявляет `"os": ["win32"]`.

## Что такое VibeForma

VibeForma — бесплатное приложение голосовой диктовки для Windows с открытым
исходным кодом (MIT): нажмите `Ctrl+Alt+Space`, говорите, и распознанный текст
появляется там, где стоит курсор — в редакторе, браузере, окне чата или IDE.
Речь распознаётся на вашей машине движками Whisper или GigaAM, файлы аудио и
видео транскрибируются, а наружу выставлен локальный HTTP API, с которым и
работает этот плагин.

- [Что такое VibeForma](https://vibeforma.pro/ru/introduction/) · [Быстрый старт](https://vibeforma.pro/ru/quickstart/) · [Установка](https://vibeforma.pro/ru/installation/)
- Исходники и релизы: [github.com/FormaMindPro/vibeforma](https://github.com/FormaMindPro/vibeforma)
- Установка одной командой (PowerShell):
  `irm https://raw.githubusercontent.com/FormaMindPro/vibeforma/main/install.ps1 | iex`
- Локальный API для агентов: [vibeforma.pro/ru/local-api](https://vibeforma.pro/ru/local-api/)
