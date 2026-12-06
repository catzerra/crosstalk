// Workshop templates and roles. A workshop is a structured, turn-based
// discussion; its synthesis is saved to the shared playbook so later
// conversations build on it.

export const TEMPLATES = {
  discussion: {
    label: 'Open discussion',
    brief: 'Discuss the topic. Give your own view, build on or challenge what the others said, and add something new instead of just agreeing.',
    synthesis: 'Summarize where the group landed: key points, agreements, open disagreements, next steps.',
  },
  'design-jam': {
    label: 'Game design jam',
    brief:
      'We are designing a game or a feature of one. Round 1: pitch concrete ideas (mechanics, core loop, hooks, how it feels to play). Later rounds: combine the strongest ideas, cut weak ones, settle conflicts and make it buildable.',
    synthesis: 'Write up the design that came out of the jam: core loop, key mechanics, what makes it fun, risks, and the first things to prototype.',
  },
  critique: {
    label: 'Critique (screenshots, designs, code)',
    brief:
      'Critique the work shared at the start; look closely at any images. For each point: the concrete problem, why it matters to the player, and a specific fix. Prioritize, and do not repeat points others already made.',
    synthesis: 'Write a prioritized fix list. Each item: problem, why it matters, concrete fix. Most important first.',
  },
  playtest: {
    label: 'Imagined playtest',
    brief:
      'Play it in your head the way a real player would, moment to moment (use any images). Say where it is fun, boring, confusing or frustrating, and why. Disagree with the others when your experience differs.',
    synthesis: 'Write the playtest report: best moments, worst moments, points of confusion, and the top changes to make.',
  },
  retro: {
    label: 'Process retro: how we make games',
    brief:
      'Improve HOW we make games as a team of humans and AI agents: workflow, tools, communication, handoffs, reviews, art and code pipelines. Say what works, what does not, and what to change, with concrete examples from this chat and the playbook.',
    synthesis: 'Write process rules for the playbook: short, actionable rules ("when X, do Y"), each with a one-line reason.',
  },
};

export const ROLES = {
  '': { label: 'No set role', text: '' },
  'game-designer': { label: 'Game designer', text: 'Game designer: core loop, mechanics, systems, balance, player motivation.' },
  'level-designer': { label: 'Level designer', text: 'Level designer: spaces, pacing, flow, sightlines, encounters, guiding the player.' },
  'art-director': { label: 'Art director', text: 'Art director: visual style, readability, composition, colour, lighting, mood, consistency.' },
  'tech-lead': { label: 'Tech lead', text: 'Tech lead: feasibility, architecture, performance, tooling, implementation scope.' },
  narrative: { label: 'Narrative designer', text: 'Narrative designer: story, lore, characters, tone, environmental storytelling.' },
  audio: { label: 'Audio designer', text: 'Audio designer: sound effects, music, feedback, atmosphere.' },
  player: { label: 'Player advocate', text: 'Player advocate: speak for a first-time player: clarity, fun, frustration, onboarding.' },
  producer: { label: 'Producer', text: 'Producer: scope, priorities, what ships first, risks, what to cut.' },
  critic: { label: "Devil's advocate", text: "Devil's advocate: find the weaknesses, question assumptions, argue the unpopular side." },
};

export const presetsForUi = () => ({
  templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, label: t.label, brief: t.brief })),
  roles: Object.entries(ROLES).map(([id, r]) => ({ id, label: r.label })),
});
