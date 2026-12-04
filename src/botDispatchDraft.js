const modes = {
  task: {
    label:["分配子任务", "Assign a subtask"],
    before:["请把以下子任务分配给 ", "Assign the following subtask to "],
    after:["：", ": "],
    auto:["分配子任务", "handle the following subtask"],
  },
  handoff: {
    label:["接管当前任务", "Take over the current task"],
    before:["请让 ", "Ask "],
    after:[" 接管当前任务：", " to take over the current task: "],
    auto:["接管当前任务", "take over the current task"],
  },
  review: {
    label:["审查", "Review"],
    before:["请让 ", "Ask "],
    after:[" 审查以下成果：", " to review the following material: "],
    auto:["审查以下成果", "review the following material"],
  },
  question: {
    label:["咨询", "Ask for advice"],
    before:["请向 ", "Ask "],
    after:[" 咨询：", " for advice: "],
    auto:["提供意见", "give advice"],
  },
};

export const dispatchModes = Object.keys(modes);
export const dispatchModeLabel = (mode, tr) => tr(...modes[mode].label);

// Only the prefix is new. Keep the operator's brief and all existing inline
// mention bindings, including duplicate display names, when inserting it.
export function botDispatchDraft(mode, bots, text, mentions, tr) {
  const action = modes[mode];
  const bindings = [];
  let prefix;
  if (bots.length) {
    prefix = tr(...action.before);
    for (const [index,bot] of bots.entries()) {
      if (index) prefix += tr(" 和 ", " and ");
      bindings.push({start:prefix.length, id:bot.id, name:bot.name});
      prefix += "@" + bot.name;
    }
    prefix += tr(...action.after);
  } else {
    prefix = tr("请自行选择合适的 Bot " + action.auto[0] + "：", "Choose a suitable Bot to " + action.auto[1] + ": ");
  }
  return {
    text:prefix + text,
    mentions:[...bindings,...mentions.map(mention => ({...mention,start:mention.start + prefix.length}))],
  };
}
