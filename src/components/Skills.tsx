import "../styles/pages.css";
import { useEffect, useState } from "react";
import { getCurrentLocale, type Locale, useI18n } from "../i18n";
import { api } from "../lib/api";
import { type LocalizedSkillError, localizeSkillError } from "../lib/errorCode";
import type { ListedSkill, SkillsView } from "../lib/types";
import { ConfirmBubble } from "./ConfirmBubble";
import { FormDialog, Row } from "./FormDialog";
import { Icon } from "./Icon";
import { Info } from "./Hint";

/** How each 秘籍 that comes with the app is called and sealed. */
const LOOKS: Record<string, { title: string; seal: string }> = {
  "commit-message": { title: "提交说明", seal: "记" },
  "code-review": { title: "审查改动", seal: "审" },
  debugging: { title: "系统排错", seal: "究" },
  "writing-tests": { title: "编写测试", seal: "验" },
  "e2e-verification": { title: "端到端验收", seal: "测" },
  refactoring: { title: "安全重构", seal: "理" },
  "writing-docs": { title: "撰写文档", seal: "述" },
  "frontend-design": { title: "界面设计", seal: "绘" },
  "release-notes": { title: "发布说明", seal: "告" },
  "security-review": { title: "安全审查", seal: "防" },
  "plugin-authoring": { title: "炼制灵宝", seal: "宝" },
  docx: { title: "Word 文档", seal: "文" },
  xlsx: { title: "Excel 表格", seal: "表" },
  pptx: { title: "PPT 演示", seal: "演" },
  pdf: { title: "PDF 文件", seal: "印" },
  image: { title: "画图", seal: "绘" },
};

interface CardProps {
  skill: ListedSkill;
  /** Something else is being changed: the switch waits. */
  held: boolean;
  /** Switch one of the app's on or off, or take one of the user's own away; resolves with what went wrong, or null. */
  onChange: (skill: ListedSkill, on: boolean, force: boolean) => Promise<string | null>;
}

/** One 秘籍: its seal and names, what it is for, and its switch, or for one of the user's own, a way to take it away. */
function Card({ skill, held, onChange }: CardProps) {
  const { locale, t } = useI18n();
  /** A change that loses something waits here to be confirmed: switching off one the user changed, or taking one away. */
  const [confirming, setConfirming] = useState(false);
  const [wrong, setWrong] = useState<string | null>(null);
  const look = LOOKS[skill.name];
  const displayTitle = locale === "en" ? skill.name : (look?.title ?? skill.name);
  const change = (on: boolean, force = false) =>
    onChange(skill, on, force).then((error) => {
      if (error === "edited") return setConfirming(true);
      setConfirming(false);
      setWrong(error);
    });
  return (
    <div className={`mcp-card ${skill.installed ? "on" : ""}`}>
      <span className={`seal mcp-seal ${skill.installed ? "lit" : ""}`} aria-hidden="true">
        {look?.seal ?? "籍"}
      </span>
      <div className="mcp-body">
        <div className="mcp-head">
          <strong>{displayTitle}</strong>
          <span className="mcp-runs mono">/{skill.name}</span>
          {skill.edited && <span className="chip pending">{t("skills.editedChip")}</span>}
        </div>
        <p className="mcp-summary" title={skill.description}>
          {skill.description}
        </p>
        {skill.installed && (
          <p className="mcp-launch mono" title={t("skills.dirTitle", { dir: skill.directory })}>
            {skill.directory}
          </p>
        )}
        {wrong && (
          <p className="hint failed" role="alert">
            {wrong}
          </p>
        )}
      </div>
      {/* What loses something asks in a bubble from the switch or the icon that asked for it. */}
      <span className="bubble-anchor">
        {skill.builtin ? (
          <label
            className="mcp-switch"
            title={
              skill.installed
                ? t("skills.switchOffTitle", { title: displayTitle })
                : t("skills.switchOnTitle", { title: displayTitle })
            }
          >
            <input type="checkbox" role="switch" checked={skill.installed} disabled={held} onChange={(event) => change(event.target.checked)} />
            <span className="track" aria-hidden="true" />
            <span className="sr-only">
              {skill.installed
                ? t("skills.switchOffSr", { title: displayTitle })
                : t("skills.switchOnSr", { title: displayTitle })}
            </span>
          </label>
        ) : (
          <button
            type="button"
            className="icon-button danger"
            aria-expanded={confirming}
            title={t("skills.removeTitle")}
            aria-label={t("skills.removeSr", { name: skill.name })}
            disabled={held}
            onClick={() => setConfirming(!confirming)}
          >
            <Icon name="trash3" size={14} />
          </button>
        )}
        {confirming && (
          <ConfirmBubble
            label={skill.builtin ? t("skills.confirmDisableLabel") : t("skills.removeTitle")}
            confirm={skill.builtin ? t("skills.confirmDisableBtn") : t("skills.confirmRemoveBtn")}
            onConfirm={() => change(false, true)}
            onCancel={() => setConfirming(false)}
          >
            <p>{skill.builtin ? t("skills.confirmDisableBody") : t("skills.confirmRemoveBody")}</p>
          </ConfirmBubble>
        )}
      </span>
    </div>
  );
}

type Way = "write" | "folder" | "git";

/** A skill's name as skills are named everywhere: lower-case letters, digits and `-`. */
const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** What went wrong putting a skill in, parsed from structured backend error codes (`[ERR_*]` / `{ code }`) and localized via `i18n`. */
export function skillProblem(error: unknown, locale: Locale = getCurrentLocale()): LocalizedSkillError {
  return localizeSkillError(error, locale);
}

/** The window for adding a 秘籍 of the user's own: written here, or put in from a folder or a Git repository. */
function SkillDialog({ onDone, onClose }: { onDone: (view: SkillsView) => void; onClose: () => void }) {
  const { locale, t } = useI18n();
  const [way, setWay] = useState<Way>("write");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [folder, setFolder] = useState("");
  const [address, setAddress] = useState("");
  const [within, setWithin] = useState("");
  const [wrong, setWrong] = useState<LocalizedSkillError | null>(null);
  const [saving, setSaving] = useState(false);
  const typed =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setWrong(null);
    };
  const ways: [Way, string][] = [
    ["write", t("skills.wayWrite")],
    ["folder", t("skills.wayFolder")],
    ["git", t("skills.wayGit")],
  ];
  const put = (close: () => void, replace = false, inside?: string) => {
    const missing =
      way === "write"
        ? !SKILL_NAME.test(name.trim())
          ? t("err.skillInvalidName")
          : !description.trim()
            ? t("skills.missingDesc")
            : !body.trim()
              ? t("skills.missingBody")
              : null
        : way === "folder"
          ? !folder.trim() && t("skills.missingFolder")
          : !/^(https?:\/\/|git@|ssh:\/\/)/.test(address.trim()) && !address.trim().endsWith(".git") && t("err.skillInvalidSource");
    if (missing) return setWrong({ text: missing });
    setSaving(true);
    setWrong(null);
    const request =
      way === "write"
        ? api.writeSkill(name.trim(), description, body, replace)
        : api.installSkill(way === "folder" ? folder.trim() : address.trim(), (inside ?? within).trim() || null, replace);
    request.then(
      (view) => {
        setSaving(false);
        onDone(view);
        close();
      },
      (error) => {
        setSaving(false);
        setWrong(skillProblem(error, locale));
      },
    );
  };
  return (
    <FormDialog
      seal="籍"
      title={t("skills.dialogTitle")}
      modes={ways}
      mode={way}
      onMode={(next) => {
        setWay(next);
        setWrong(null);
      }}
      wrong={
        wrong &&
        ((close) => (
          <>
            {wrong.text}
            {wrong.replace && (
              <button type="button" className="button outline red small" disabled={saving} onClick={() => put(close, true)}>
                {t("skills.replaceBtn")}
              </button>
            )}
            {wrong.choices && (
              <span className="skill-choices">
                {wrong.choices.map((choice) => (
                  <button
                    key={choice}
                    type="button"
                    className="button outline small mono"
                    disabled={saving}
                    onClick={() => {
                      const inside = within.trim() ? `${within.trim().replace(/\/+$/, "")}/${choice}` : choice;
                      setWithin(inside);
                      put(close, false, inside);
                    }}
                  >
                    {choice}
                  </button>
                ))}
              </span>
            )}
          </>
        ))
      }
      onClose={onClose}
      onSubmit={(close) => put(close)}
      actions={(close) => (
        <>
          <button type="submit" className="button primary" disabled={saving}>
            {saving ? (way === "git" ? t("skills.downloadingBtn") : t("skills.installingBtn")) : t("skills.submitBtn")}
          </button>
          <button type="button" className="button text" onClick={close}>
            {t("skills.cancelBtn")}
          </button>
        </>
      )}
    >
      {way === "write" && (
        <>
          <Row label={t("skills.nameLabel")} htmlFor="skill-name" hint={t("skills.nameHint")}>
            <input
              id="skill-name"
              className="input mono"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder={t("skills.namePlaceholder")}
              value={name}
              onChange={(event) => typed(setName)(event.target.value)}
            />
          </Row>
          <Row label={t("skills.descLabel")} htmlFor="skill-description" hint={t("skills.descHint")}>
            <input
              id="skill-description"
              className="input"
              placeholder={t("skills.descPlaceholder")}
              value={description}
              onChange={(event) => typed(setDescription)(event.target.value)}
            />
          </Row>
          <Row label={t("skills.bodyLabel")} htmlFor="skill-body" hint={t("skills.bodyHint")}>
            <textarea
              id="skill-body"
              className="input config"
              rows={10}
              placeholder={"## Steps\n\n1. ...\n2. ..."}
              value={body}
              onChange={(event) => typed(setBody)(event.target.value)}
            />
          </Row>
        </>
      )}
      {way === "folder" && (
        <Row label={t("skills.folderLabel")} htmlFor="skill-folder" hint={t("skills.folderHint")}>
          <div className="inline wide">
            <input
              id="skill-folder"
              className="input mono"
              autoFocus
              spellCheck={false}
              placeholder="D:\skills\pdf"
              value={folder}
              onChange={(event) => typed(setFolder)(event.target.value)}
            />
            <button
              type="button"
              className="button outline"
              onClick={() =>
                api.pickFolder(t("skills.pickTitle")).then((picked) => {
                  if (picked) typed(setFolder)(picked);
                })
              }
            >
              {t("skills.pickBtn")}
            </button>
          </div>
        </Row>
      )}
      {way === "git" && (
        <>
          <Row label={t("skills.gitAddressLabel")} htmlFor="skill-address" hint={t("skills.gitAddressHint")}>
            <input
              id="skill-address"
              className="input mono"
              autoFocus
              spellCheck={false}
              placeholder="https://github.com/anthropics/skills/tree/main/skills/pdf"
              value={address}
              onChange={(event) => typed(setAddress)(event.target.value)}
            />
          </Row>
          <Row label={t("skills.gitSubpathLabel")} htmlFor="skill-within" hint={t("skills.gitSubpathHint")}>
            <input
              id="skill-within"
              className="input mono"
              spellCheck={false}
              placeholder={t("skills.gitSubpathPlaceholder")}
              value={within}
              onChange={(event) => typed(setWithin)(event.target.value)}
            />
          </Row>
        </>
      )}
    </FormDialog>
  );
}

/**
 * The 秘籍 page: the skills that come with the app, each kept out of the 分身's sight until switched on, and the
 * user's own, in the user's skills directory.
 */
export function SkillsPage({ onChanged, embedded = false }: { onChanged: () => void; embedded?: boolean }) {
  const { t } = useI18n();
  const [view, setView] = useState<SkillsView | null>(null);
  const [wrong, setWrong] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** The add window while it is open; a fresh one each time it is opened. */
  const [adding, setAdding] = useState<object | null>(null);
  useEffect(() => {
    api.listSkills().then(setView, (error) => setWrong(String(error)));
  }, []);
  const change = (skill: ListedSkill, on: boolean, force: boolean): Promise<string | null> => {
    setSaving(true);
    const request = skill.builtin ? api.switchSkill(skill.name, on, force) : api.removeSkill(skill.name);
    return request.then(
      (next) => {
        setSaving(false);
        setView(next);
        onChanged();
        return null;
      },
      (error) => {
        setSaving(false);
        return String(error);
      },
    );
  };
  const builtIn = view?.skills.filter((skill) => skill.builtin) ?? [];
  const own = view?.skills.filter((skill) => !skill.builtin) ?? [];
  const body = (
    <>
        <section>
          <h1>
            {t("skills.heading")}
            <Info>{t("skills.leadInfo")}</Info>
          </h1>
          {wrong && (
            <p className="hint failed" role="alert">
              {wrong}
            </p>
          )}
        </section>

        <section>
          <h2>
            {t("skills.builtinHeading")}
            <Info>{t("skills.builtinInfo")}</Info>
          </h2>
          <div className="mcp-list">
            {builtIn.map((skill) => (
              <Card key={skill.name} skill={skill} held={saving} onChange={change} />
            ))}
          </div>
        </section>

        <section>
          <div className="section-head">
            <h2>
              {t("skills.ownHeading")}
              <Info label={t("skills.ownInfoLabel")}>
                SKILL.md (<span className="mono">{view?.folder ?? "~/.odg/skills"}</span> / <span className="mono">.odg/skills</span>)
              </Info>
            </h2>
            <button type="button" className="button outline small" disabled={saving} onClick={() => setAdding({})}>
              {t("skills.addBtn")}
            </button>
          </div>
          {view && own.length === 0 && <p className="muted">{t("skills.ownEmpty")}</p>}
          <div className="mcp-list">
            {own.map((skill) => (
              <Card key={skill.directory} skill={skill} held={saving} onChange={change} />
            ))}
          </div>
        </section>
    </>
  );
  const modal = adding && (
    <SkillDialog
      onDone={(next) => {
        setView(next);
        onChanged();
      }}
      // Its close comes a moment after it shuts: it lets go only of the window it opened, not one opened since.
      onClose={() => setAdding((now) => (now === adding ? null : now))}
    />
  );
  if (embedded) {
    return (
      <>
        {body}
        {modal}
      </>
    );
  }
  return (
    <div className="settings">
      <div className="settings-inner">{body}</div>
      {modal}
    </div>
  );
}
