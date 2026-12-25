/**
 * Monaco, bundled with the app. Left to itself, @monaco-editor/react loads it from a public CDN,
 * which our Content-Security-Policy forbids and which needs internet access.
 *
 * Several megabytes: use `CodeEditor`, which loads this module when an editor is shown.
 */

import * as monaco from 'monaco-editor';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import CssWorker from 'monaco-editor/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/language/html/html.worker?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker?worker';
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker';
import Editor, { loader } from '@monaco-editor/react';

const LANGUAGE_WORKERS: Record<string, new () => Worker> = {
  css: CssWorker,
  scss: CssWorker,
  less: CssWorker,
  html: HtmlWorker,
  handlebars: HtmlWorker,
  razor: HtmlWorker,
  json: JsonWorker,
  typescript: TsWorker,
  javascript: TsWorker,
};

self.MonacoEnvironment = {
  getWorker: (_moduleId, label) => new (LANGUAGE_WORKERS[label] ?? EditorWorker)(),
};

loader.config({ monaco });

export default Editor;
