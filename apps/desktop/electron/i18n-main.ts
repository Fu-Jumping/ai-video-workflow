// Electron Main Process multilingual catalog (zh-CN / en / ja / fr / es).
// Zero renderer dependencies; strictly typed so missing keys fail TypeScript compilation.

import { translateUiText } from "../src/shared/i18n/engine.js";
import {
  isLocaleMode,
  resolveEffectiveLocale,
  type LocaleMode,
  type ResolvedLocale,
} from "../src/shared/i18n/locales.js";

export interface MainProcessStrings {
  readonly selectProjectFolderTitle: string;
  readonly selectProjectFolderButton: string;
  readonly selectFilesDefaultTitle: string;
  readonly incidentTitle: string;
  readonly incidentRecoverableMessage: string;
  readonly incidentFatalMessage: string;
  readonly incidentDetail: string;
  readonly acknowledgeButton: string;
  readonly materialNotReadyMessage: string;
  readonly materialNotReadyDetail: string;
  readonly materialOpenFailedTitle: string;
  readonly materialOpenFailedDetail: string;
  readonly serviceNotStartedTitle: string;
  readonly serviceNotStartedDetail: string;
  readonly serviceStoppedTitle: string;
  readonly serviceStoppedMessage: string;
  readonly previousIncidentTitle: string;
  readonly previousIncidentMessage: string;
  readonly previousIncidentContinueButton: string;
  readonly runtimeIncidentRecordedMessage: string;
  readonly menuEdit: string;
  readonly menuUndo: string;
  readonly menuRedo: string;
  readonly menuCut: string;
  readonly menuCopy: string;
  readonly menuPaste: string;
  readonly menuSelectAll: string;
  readonly menuView: string;
  readonly menuReload: string;
  readonly menuToggleFullScreen: string;
  readonly menuWindow: string;
  readonly menuMinimize: string;
  readonly menuClose: string;
  readonly menuHide: string;
  readonly menuHideOthers: string;
  readonly menuShowAll: string;
  readonly menuQuit: string;
}

export const MAIN_PROCESS_STRINGS: Readonly<Record<ResolvedLocale, MainProcessStrings>> = {
  "zh-CN": {
    selectProjectFolderTitle: "选择创作项目文件夹",
    selectProjectFolderButton: "选择此文件夹",
    selectFilesDefaultTitle: "选择文件",
    incidentTitle: "需要重新核对",
    incidentRecoverableMessage: "应用遇到运行问题，已有项目事实保留。",
    incidentFatalMessage: "应用需要关闭，已有项目事实保留。",
    incidentDetail: "请重新打开应用，在任务中心核对未完成任务与回执。技术信息已记录在应用文件日志中。",
    acknowledgeButton: "知道了",
    materialNotReadyMessage: "材料尚未生成，或部分机器记录需要核对。",
    materialNotReadyDetail: "请回到应用查看对应事实；未完成重建的材料不会作为最新回执打开。",
    materialOpenFailedTitle: "材料未打开",
    materialOpenFailedDetail: "请在项目文件夹中定位材料，并在应用内核对最新事实。技术信息已记录在文件日志中。",
    serviceNotStartedTitle: "本地服务未启动",
    serviceNotStartedDetail: "已有项目事实保留。请重新打开应用；如仍无法启动，可查看应用文件日志。",
    serviceStoppedTitle: "本地服务已停止",
    serviceStoppedMessage: "已有项目事实保留。请重新打开应用，在任务中心核对未完成任务。",
    previousIncidentTitle: "核对上次运行",
    previousIncidentMessage: "上次运行出现异常，请在任务中心核对未完成任务和已有回执。",
    previousIncidentContinueButton: "继续打开",
    runtimeIncidentRecordedMessage: "运行出现异常。已完成的项目事实保留，请重新打开应用核对未完成任务。",
    menuEdit: "编辑",
    menuUndo: "撤销",
    menuRedo: "重做",
    menuCut: "剪切",
    menuCopy: "复制",
    menuPaste: "粘贴",
    menuSelectAll: "全选",
    menuView: "视图",
    menuReload: "重新加载",
    menuToggleFullScreen: "切换全屏",
    menuWindow: "窗口",
    menuMinimize: "最小化",
    menuClose: "关闭窗口",
    menuHide: "隐藏 CraneFilm",
    menuHideOthers: "隐藏其他",
    menuShowAll: "显示全部",
    menuQuit: "退出 CraneFilm",
  },
  "zh-TW": {
    selectProjectFolderTitle: "選擇創作專案資料夾",
    selectProjectFolderButton: "選擇此資料夾",
    selectFilesDefaultTitle: "選擇檔案",
    incidentTitle: "需要重新核對",
    incidentRecoverableMessage: "應用程式發生執行問題，既有專案資料均已保留。",
    incidentFatalMessage: "應用程式需要關閉，既有專案資料均已保留。",
    incidentDetail: "請重新開啟應用程式，並至工作中心核對未完成的工作與處理紀錄。技術資訊已寫入本機日誌檔。",
    acknowledgeButton: "知道了",
    materialNotReadyMessage: "資料尚未產生，或部分系統紀錄需要核對。",
    materialNotReadyDetail: "請返回應用程式查看最新紀錄；尚未完成重建的資料不會作為最新紀錄開啟。",
    materialOpenFailedTitle: "無法開啟資料",
    materialOpenFailedDetail: "請在專案資料夾中尋找該檔案，並於應用程式內核對最新狀態。技術資訊已記錄於日誌檔中。",
    serviceNotStartedTitle: "本機服務未能啟動",
    serviceNotStartedDetail: "既有專案資料均已保留。請重新開啟應用程式；若仍無法啟動，請檢視本機日誌檔。",
    serviceStoppedTitle: "本機服務已停止",
    serviceStoppedMessage: "既有專案資料均已保留。請重新開啟應用程式，並於工作中心核對未完成的工作。",
    previousIncidentTitle: "核對上次執行狀態",
    previousIncidentMessage: "上次執行意外中斷，請至工作中心核對未完成的工作與既有紀錄。",
    previousIncidentContinueButton: "繼續開啟",
    runtimeIncidentRecordedMessage: "執行時發生異常。已完成之專案資料皆已保留，請重新開啟應用程式核對未完成的工作。",
    menuEdit: "編輯",
    menuUndo: "復原",
    menuRedo: "重做",
    menuCut: "剪下",
    menuCopy: "複製",
    menuPaste: "貼上",
    menuSelectAll: "全選",
    menuView: "檢視",
    menuReload: "重新載入",
    menuToggleFullScreen: "切換全螢幕",
    menuWindow: "視窗",
    menuMinimize: "最小化",
    menuClose: "關閉視窗",
    menuHide: "隱藏 CraneFilm",
    menuHideOthers: "隱藏其他",
    menuShowAll: "顯示全部",
    menuQuit: "結束 CraneFilm",
  },
  en: {
    selectProjectFolderTitle: "Select Film Project Folder",
    selectProjectFolderButton: "Select Folder",
    selectFilesDefaultTitle: "Select Files",
    incidentTitle: "Review Required",
    incidentRecoverableMessage: "CraneFilm encountered a runtime issue. Your existing project files are safe.",
    incidentFatalMessage: "CraneFilm needs to close. Your existing project files are safe.",
    incidentDetail: "Reopen CraneFilm and check pending tasks and receipts in the Task Center. Technical details were written to the local app log.",
    acknowledgeButton: "OK",
    materialNotReadyMessage: "Material has not been generated yet, or some runtime records need review.",
    materialNotReadyDetail: "Return to CraneFilm to inspect the latest records. Unrebuilt materials will not open as the latest receipt.",
    materialOpenFailedTitle: "Could Not Open Material",
    materialOpenFailedDetail: "Locate the file inside your project folder and verify the latest status in CraneFilm. Technical details were logged locally.",
    serviceNotStartedTitle: "Local Service Failed to Start",
    serviceNotStartedDetail: "Your project files are safe. Reopen CraneFilm; if it still fails to start, inspect the local app log.",
    serviceStoppedTitle: "Local Service Stopped",
    serviceStoppedMessage: "Your project files are safe. Reopen CraneFilm and review pending tasks in the Task Center.",
    previousIncidentTitle: "Review Previous Session",
    previousIncidentMessage: "The previous session ended unexpectedly. Please review pending tasks and receipts in the Task Center.",
    previousIncidentContinueButton: "Continue",
    runtimeIncidentRecordedMessage: "A runtime error occurred. Completed project data is preserved; reopen CraneFilm to check pending tasks.",
    menuEdit: "Edit",
    menuUndo: "Undo",
    menuRedo: "Redo",
    menuCut: "Cut",
    menuCopy: "Copy",
    menuPaste: "Paste",
    menuSelectAll: "Select All",
    menuView: "View",
    menuReload: "Reload",
    menuToggleFullScreen: "Toggle Full Screen",
    menuWindow: "Window",
    menuMinimize: "Minimize",
    menuClose: "Close Window",
    menuHide: "Hide CraneFilm",
    menuHideOthers: "Hide Others",
    menuShowAll: "Show All",
    menuQuit: "Quit CraneFilm",
  },
  ja: {
    selectProjectFolderTitle: "制作プロジェクトフォルダを選択",
    selectProjectFolderButton: "このフォルダを選択",
    selectFilesDefaultTitle: "ファイルを選択",
    incidentTitle: "確認が必要です",
    incidentRecoverableMessage: "アプリで実行時の問題が発生しました。既存のプロジェクトデータは保護されています。",
    incidentFatalMessage: "アプリを終了する必要があります。既存のプロジェクトデータは保護されています。",
    incidentDetail: "アプリを再起動し、タスクセンターで未完了タスクと処理履歴を確認してください。技術情報はローカルログに記録されています。",
    acknowledgeButton: "了解",
    materialNotReadyMessage: "資料がまだ生成されていないか、一部の実行記録の確認が必要です。",
    materialNotReadyDetail: "アプリに戻って最新の記録を確認してください。再構築が完了していない資料は最新として開かれません。",
    materialOpenFailedTitle: "資料を開けませんでした",
    materialOpenFailedDetail: "プロジェクトフォルダ内で対象ファイルを確認し、アプリ上で最新状態をご確認ください。技術情報はログに記録されています。",
    serviceNotStartedTitle: "ローカルサービスを起動できませんでした",
    serviceNotStartedDetail: "プロジェクトデータは保護されています。アプリを再起動し、解決しない場合はローカルログをご確認ください。",
    serviceStoppedTitle: "ローカルサービスが停止しました",
    serviceStoppedMessage: "プロジェクトデータは保護されています。アプリを再起動し、タスクセンターで未完了タスクを確認してください。",
    previousIncidentTitle: "前回のセッションを確認",
    previousIncidentMessage: "前回のセッションが予期せず終了しました。タスクセンターで未完了タスクと処理履歴を確認してください。",
    previousIncidentContinueButton: "続行して開く",
    runtimeIncidentRecordedMessage: "実行時エラーが発生しました。完了済みのプロジェクトデータは保持されています。アプリを再起動して未完了タスクを確認してください。",
    menuEdit: "編集",
    menuUndo: "元に戻す",
    menuRedo: "やり直す",
    menuCut: "切り取り",
    menuCopy: "コピー",
    menuPaste: "貼り付け",
    menuSelectAll: "すべて選択",
    menuView: "表示",
    menuReload: "再読み込み",
    menuToggleFullScreen: "フルスクリーン切り替え",
    menuWindow: "ウインドウ",
    menuMinimize: "しまう",
    menuClose: "ウインドウを閉じる",
    menuHide: "CraneFilm を隠す",
    menuHideOthers: "ほかを隠す",
    menuShowAll: "すべてを表示",
    menuQuit: "CraneFilm を終了",
  },
  fr: {
    selectProjectFolderTitle: "Sélectionner un dossier de projet",
    selectProjectFolderButton: "Choisir ce dossier",
    selectFilesDefaultTitle: "Sélectionner des fichiers",
    incidentTitle: "Vérification requise",
    incidentRecoverableMessage: "Une erreur d'exécution est survenue. Vos fichiers de projet existants sont préservés.",
    incidentFatalMessage: "CraneFilm doit fermer. Vos fichiers de projet existants sont préservés.",
    incidentDetail: "Rouvrez CraneFilm et vérifiez les tâches en attente ainsi que les reçus dans le Centre de tâches. Les détails techniques ont été consignés dans le journal local.",
    acknowledgeButton: "OK",
    materialNotReadyMessage: "Le document n'est pas encore généré ou certains enregistrements doivent être vérifiés.",
    materialNotReadyDetail: "Revenez dans CraneFilm pour consulter l'état le plus récent. Les documents incomplets ne s'ouvrent pas comme dernière version.",
    materialOpenFailedTitle: "Impossible d'ouvrir le document",
    materialOpenFailedDetail: "Localisez le fichier dans le dossier du projet et vérifiez l'état dans CraneFilm. Les détails techniques ont été enregistrés dans le journal.",
    serviceNotStartedTitle: "Échec du démarrage du service local",
    serviceNotStartedDetail: "Vos fichiers de projet sont intacts. Rouvrez CraneFilm ; si le problème persiste, consultez le journal local.",
    serviceStoppedTitle: "Service local arrêté",
    serviceStoppedMessage: "Vos fichiers de projet sont intacts. Rouvrez CraneFilm et vérifiez les tâches en attente dans le Centre de tâches.",
    previousIncidentTitle: "Vérifier la session précédente",
    previousIncidentMessage: "La session précédente s'est interrompue de manière inattendue. Veuillez vérifier les tâches en attente dans le Centre de tâches.",
    previousIncidentContinueButton: "Continuer",
    runtimeIncidentRecordedMessage: "Une erreur d'exécution s'est produite. Les données validées du projet sont conservées ; rouvrez CraneFilm pour vérifier les tâches en attente.",
    menuEdit: "Édition",
    menuUndo: "Annuler",
    menuRedo: "Rétablir",
    menuCut: "Couper",
    menuCopy: "Copier",
    menuPaste: "Coller",
    menuSelectAll: "Tout sélectionner",
    menuView: "Affichage",
    menuReload: "Recharger",
    menuToggleFullScreen: "Plein écran",
    menuWindow: "Fenêtre",
    menuMinimize: "Réduire",
    menuClose: "Fermer la fenêtre",
    menuHide: "Masquer CraneFilm",
    menuHideOthers: "Masquer les autres",
    menuShowAll: "Tout afficher",
    menuQuit: "Quitter CraneFilm",
  },
  es: {
    selectProjectFolderTitle: "Seleccionar carpeta del proyecto",
    selectProjectFolderButton: "Seleccionar carpeta",
    selectFilesDefaultTitle: "Seleccionar archivos",
    incidentTitle: "Revisión necesaria",
    incidentRecoverableMessage: "CraneFilm encontró un problema de ejecución. Los archivos existentes del proyecto están a salvo.",
    incidentFatalMessage: "CraneFilm debe cerrarse. Los archivos existentes del proyecto están a salvo.",
    incidentDetail: "Vuelve a abrir CraneFilm y revisa las tareas pendientes y recibos en el Centro de tareas. Los detalles técnicos se guardaron en el registro local.",
    acknowledgeButton: "Entendido",
    materialNotReadyMessage: "El material aún no se ha generado o algunos registros requieren revisión.",
    materialNotReadyDetail: "Vuelve a CraneFilm para comprobar el estado más reciente. Los materiales sin reconstruir no se abrirán como recibo actual.",
    materialOpenFailedTitle: "No se pudo abrir el material",
    materialOpenFailedDetail: "Ubica el archivo dentro de la carpeta del proyecto y verifica el estado actual en CraneFilm. Los detalles técnicos se guardaron en el registro.",
    serviceNotStartedTitle: "No se pudo iniciar el servicio local",
    serviceNotStartedDetail: "Tus archivos del proyecto están a salvo. Vuelve a abrir CraneFilm; si sigue fallando, revisa el registro local.",
    serviceStoppedTitle: "El servicio local se detuvo",
    serviceStoppedMessage: "Tus archivos del proyecto están a salvo. Vuelve a abrir CraneFilm y revisa las tareas pendientes en el Centro de tareas.",
    previousIncidentTitle: "Revisar sesión anterior",
    previousIncidentMessage: "La sesión anterior terminó de forma inesperada. Revisa las tareas pendientes y los recibos en el Centro de tareas.",
    previousIncidentContinueButton: "Continuar",
    runtimeIncidentRecordedMessage: "Ocurrió un error de ejecución. Los datos completados del proyecto se conservan; vuelve a abrir CraneFilm para revisar las tareas pendientes.",
    menuEdit: "Edición",
    menuUndo: "Deshacer",
    menuRedo: "Rehacer",
    menuCut: "Cortar",
    menuCopy: "Copiar",
    menuPaste: "Pegar",
    menuSelectAll: "Seleccionar todo",
    menuView: "Visualización",
    menuReload: "Recargar",
    menuToggleFullScreen: "Pantalla completa",
    menuWindow: "Ventana",
    menuMinimize: "Minimizar",
    menuClose: "Cerrar ventana",
    menuHide: "Ocultar CraneFilm",
    menuHideOthers: "Ocultar otros",
    menuShowAll: "Mostrar todo",
    menuQuit: "Salir de CraneFilm",
  },
};

export interface MacMenuTemplateItem {
  label?: string;
  role?: string;
  type?: "separator";
  submenu?: MacMenuTemplateItem[];
}

/** U-215: macOS 多语言精简主菜单模板（保留 Cmd+C/V/X/A/Z 等原生角色快捷键）。 */
export function buildMacAppMenuTemplate(strings: MainProcessStrings): MacMenuTemplateItem[] {
  return [
    {
      label: "CraneFilm",
      submenu: [
        { role: "hide", label: strings.menuHide },
        { role: "hideOthers", label: strings.menuHideOthers },
        { role: "unhide", label: strings.menuShowAll },
        { type: "separator" },
        { role: "quit", label: strings.menuQuit },
      ],
    },
    {
      label: strings.menuEdit,
      submenu: [
        { role: "undo", label: strings.menuUndo },
        { role: "redo", label: strings.menuRedo },
        { type: "separator" },
        { role: "cut", label: strings.menuCut },
        { role: "copy", label: strings.menuCopy },
        { role: "paste", label: strings.menuPaste },
        { role: "selectAll", label: strings.menuSelectAll },
      ],
    },
    {
      label: strings.menuView,
      submenu: [
        { role: "reload", label: strings.menuReload },
        { role: "togglefullscreen", label: strings.menuToggleFullScreen },
      ],
    },
    {
      label: strings.menuWindow,
      submenu: [
        { role: "minimize", label: strings.menuMinimize },
        { role: "close", label: strings.menuClose },
      ],
    },
  ];
}

export function resolveMainLocale(mode: LocaleMode, preferredLanguages?: string | readonly string[]): ResolvedLocale {
  return resolveEffectiveLocale(mode, preferredLanguages);
}

export function getMainProcessStrings(
  mode: LocaleMode,
  preferredLanguages?: string | readonly string[],
): MainProcessStrings {
  return MAIN_PROCESS_STRINGS[resolveMainLocale(mode, preferredLanguages)];
}

export function parseStoredLocaleMode(value: unknown): LocaleMode {
  return isLocaleMode(value) ? value : "system";
}

export function translateMainDynamicText(
  text: string,
  mode: LocaleMode,
  preferredLanguages?: string | readonly string[],
): string {
  return translateUiText(text, resolveMainLocale(mode, preferredLanguages));
}
