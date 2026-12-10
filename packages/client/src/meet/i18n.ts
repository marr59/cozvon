/**
 * The interface in two languages, picked by the browser: Russian when Russian
 * is anywhere among the person's preferred languages, English for everybody
 * else. Anywhere rather than first, because plenty of Russian speakers abroad
 * run their system in English with Russian second. There is no switch on screen
 * and nothing is stored -- two people in one call can each see their own
 * language.
 *
 * Every text a person can see belongs here, not in App.tsx. `en` is typed as
 * `typeof ru`, so a text added to one language and forgotten in the other does
 * not compile.
 */
const ru = {
  title: 'Созвон',

  // Start page
  homeHint: 'Создай комнату и отправь ссылку — собеседник просто откроет её в браузере.',
  createRoom: 'Создать комнату',

  // The call is over
  peerGone: 'Собеседник не вернулся',
  peerGoneHint: 'У него пропала связь, и он не переподключился. Если хочешь подождать в комнате — нажми «Войти снова».',
  peerHungUp: 'Собеседник завершил звонок',
  peerHungUpHint: 'Звонок окончен. Если хочешь продолжить — нажми «Войти снова».',
  rejoin: 'Войти снова',

  // Opened again in another window
  replaced: 'Звонок открыт в другом окне',
  replacedHint: 'Ты открыл эту же комнату ещё раз, и звонок продолжается там. Эту вкладку можно закрыть.',
  takeBack: 'Вернуть звонок сюда',

  // Full room
  full: 'Комната заполнена',
  fullHint: (room: string, max: number) =>
    `В комнате «${room}» заняты все места${max > 0 ? ` (максимум ${max})` : ''}. Зайди, когда кто-нибудь выйдет.`,
  tryAgain: 'Попробовать снова',
  toHome: 'На главную',

  // Errors
  errorTitle: 'Не получилось',
  mediaLost: 'Камера или микрофон пропали. Обнови страницу и разреши доступ.',
  mediaDenied: 'Нет доступа к камере или микрофону. Разреши доступ в браузере и обнови страницу.',
  badRoomName: 'Некорректное имя комнаты',

  // Connection status over the picture
  connecting: 'Подключаюсь…',
  reconnecting: 'Связь прервалась — переподключаюсь…',
  reconnectingHint: 'Страницу обновлять не нужно, вернёмся сами',
  peerAway: 'У собеседника прервалась связь',
  peerAwayHint: 'Оставайся на странице — он вернётся сам, как только связь восстановится',
  waiting: 'Ждём собеседника',
  roomName: (room: string) => `Комната «${room}»`,

  // Inviting
  copyLink: 'Скопировать ссылку',
  linkCopied: 'Ссылка скопирована',
  linkShort: 'Ссылка',
  copiedShort: 'Скопировано',
  invite: (url: string) =>
    `Го созвон!\n\n` +
    `Я жду тебя в комнате:\n${url}\n\n` +
    `⚠️ Важно: не открывай ссылку внутри Telegram.\n` +
    `Скопируй её и вставь в любой браузер.\n\n` +
    `Если связь прервётся — просто останься на странице, она восстановится сама.`,

  // Windows with people
  swap: 'Поменять местами',
  swapOrDrag: 'Поменять местами, или перетащи в угол',
  drag: 'Перетащи в любой угол',
  cameraOffTile: 'Камера выключена',
  playing: 'играет',

  // Controls
  micOn: 'Микрофон вкл',
  micOff: 'Микрофон выкл',
  camOn: 'Камера вкл',
  camOff: 'Камера выкл',
  switchCamera: 'Сменить камеру',
  switchingCamera: 'Переключаю…',
  toFrontCamera: 'Переключить на фронтальную камеру',
  toBackCamera: 'Переключить на заднюю камеру',
  noSecondCamera: 'Вторая камера не найдена',
  cameraLost: 'Камера не открылась. Обнови страницу, чтобы вернуть видео.',
  cameraKept: 'Не получилось переключить камеру — осталась прежняя',
  hangUp: 'Завершить',
  hangUpTitle: 'Завершить звонок',

  // Screen sharing
  shareScreen: 'Показать экран',
  stopSharing: 'Остановить показ',
  shareFailed: 'Не получилось начать показ экрана.',
  sharingScreen: 'Ты показываешь экран',
  sharingBoth: 'Экран + студийный звук',

  // Studio audio
  studioLive: 'Студийный звук идёт',
  studioSilent: 'Студийный звук включён, но сигнала нет уже несколько секунд',
  floorBusy: 'Сейчас играет другой участник — дождись, пока он закончит',
  floorHeldTitle: 'Сейчас играет другой участник',
  floorHeld: 'Играет другой',
  takeFloor: 'Взять слово (студийный звук)',
  releaseFloor: 'Закончить и передать слово',
  remoteStudio: 'Студийный звук участника',
  studioVolume: 'Громкость студийного звука',
  studioHelp: 'Выбери вход, в который DAW отдаёт звук. Запусти воспроизведение — полоска ниже должна двигаться. Обработка голоса отключена, звук идёт в стерео 256 кбит/с.',
  audioInput: 'Аудиовход',
  signalLevel: 'Уровень сигнала',
  signalOk: 'Сигнал есть — можно включать.',
  signalNone: 'Сигнала нет. Проверь, что DAW играет и её выход идёт в это устройство. Если ты сам перестал слышать звук — выбери в DAW не BlackHole напрямую, а Multi-Output Device.',
  inputFailed: 'Этот вход не открылся. Выбери другой.',
  studioFailed: 'Не получилось открыть этот аудиовход. Проверь, что DAW отдаёт звук в выбранное устройство.',
  turnOn: 'Включить',
  cancel: 'Отмена',
};

const en: typeof ru = {
  title: 'Cozvon',

  homeHint: 'Create a room and send the link. The other person just opens it in a browser.',
  createRoom: 'Create a room',

  peerGone: 'The other person didn’t come back',
  peerGoneHint: 'They lost their connection and didn’t reconnect. To wait for them in the room, press “Rejoin”.',
  peerHungUp: 'The other person ended the call',
  peerHungUpHint: 'The call is over. To carry on, press “Rejoin”.',
  rejoin: 'Rejoin',

  replaced: 'The call is open in another window',
  replacedHint: 'You opened this room again and the call is continuing there. You can close this tab.',
  takeBack: 'Bring the call back here',

  full: 'The room is full',
  fullHint: (room, max) =>
    `All seats in “${room}” are taken${max > 0 ? ` (maximum ${max})` : ''}. Come back when someone leaves.`,
  tryAgain: 'Try again',
  toHome: 'Home page',

  errorTitle: 'Something went wrong',
  mediaLost: 'The camera or microphone was lost. Reload the page and allow access.',
  mediaDenied: 'No access to the camera or microphone. Allow access in your browser and reload the page.',
  badRoomName: 'This room name isn’t valid',

  connecting: 'Connecting…',
  reconnecting: 'Connection lost. Reconnecting…',
  reconnectingHint: 'No need to reload, we’ll get you back in',
  peerAway: 'The other person lost their connection',
  peerAwayHint: 'Stay on this page. They’ll be back as soon as their connection recovers',
  waiting: 'Waiting for the other person',
  roomName: (room) => `Room “${room}”`,

  copyLink: 'Copy link',
  linkCopied: 'Link copied',
  linkShort: 'Copy link',
  copiedShort: 'Copied',
  invite: (url) =>
    `Let’s hop on a call!\n\n` +
    `I’m waiting for you in the room:\n${url}\n\n` +
    `⚠️ Important: don’t open the link inside Telegram.\n` +
    `Copy it and paste it into any browser.\n\n` +
    `If the connection drops, just stay on the page. It will come back by itself.`,

  swap: 'Swap views',
  swapOrDrag: 'Swap views, or drag to a corner',
  drag: 'Drag to any corner',
  cameraOffTile: 'Camera is off',
  playing: 'playing',

  micOn: 'Mic on',
  micOff: 'Mic off',
  camOn: 'Camera on',
  camOff: 'Camera off',
  switchCamera: 'Switch camera',
  switchingCamera: 'Switching…',
  toFrontCamera: 'Switch to the front camera',
  toBackCamera: 'Switch to the back camera',
  noSecondCamera: 'No second camera found',
  cameraLost: 'The camera didn’t open. Reload the page to get your video back.',
  cameraKept: 'Couldn’t switch cameras, so the previous one is still on',
  hangUp: 'End call',
  hangUpTitle: 'End call',

  shareScreen: 'Share screen',
  stopSharing: 'Stop sharing',
  shareFailed: 'Couldn’t start screen sharing.',
  sharingScreen: 'You’re sharing your screen',
  sharingBoth: 'Screen + studio audio',

  studioLive: 'Studio audio is live',
  studioSilent: 'Studio audio is on, but there has been no signal for several seconds',
  floorBusy: 'Someone else is playing. Wait until they finish',
  floorHeldTitle: 'Someone else is playing',
  floorHeld: 'Someone is playing',
  takeFloor: 'Take the floor (studio audio)',
  releaseFloor: 'Finish and hand over',
  remoteStudio: 'Studio audio from another participant',
  studioVolume: 'Studio audio volume',
  studioHelp: 'Choose the input your DAW sends audio to. Start playback and the bar below should move. Voice processing is off, and the audio goes out in stereo at 256 kbps.',
  audioInput: 'Audio input',
  signalLevel: 'Signal level',
  signalOk: 'Signal detected. You can turn it on.',
  signalNone: 'No signal. Check that your DAW is playing and that its output goes to this device. If you can’t hear the sound yourself any more, choose a Multi-Output Device in your DAW instead of BlackHole directly.',
  inputFailed: 'This input didn’t open. Choose another one.',
  studioFailed: 'Couldn’t open this audio input. Check that your DAW sends audio to the selected device.',
  turnOn: 'Turn on',
  cancel: 'Cancel',
};

const preferred = navigator.languages?.length ? navigator.languages : [navigator.language ?? ''];
export const lang: 'ru' | 'en' = preferred.some((l) => /^ru(-|$)/i.test(l)) ? 'ru' : 'en';
export const t = lang === 'ru' ? ru : en;

// index.html is one static file for everybody, so the page's own language and
// the tab title are set here.
document.documentElement.lang = lang;
document.title = t.title;
