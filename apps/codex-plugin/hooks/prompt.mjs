const id = /^[a-f0-9]{24}$/;
const alias = /^[a-z][a-z-]{0,31}$/;
const topicPhrase = /^[a-z][a-z-]{1,23}( [a-z][a-z-]{1,23}){0,2}$/;
const streamientCodexPlugin = /\bStreamient (Codex plugins?)\b/gi;
const followUp = /^(?:why(?: that choice)?|how so|what about that|what did we decide|what was (?:the|our) decision|tell me more|please elaborate|and why|continue|go on|proceed)[?.!]?$/i;
const taskResume = /^(?:please )?(?:continue|resume|pick up) ((?:the )?[a-z][a-z -]{1,119})[.!?]?$/i;
const conjunction = /\b(?:and|or)\b/i;
const instruction = /^(?:check|review|update) (?:the )?([a-z-]+(?: [a-z-]+){0,2})[.!]?$/i;
const instructionPhrases = new Set(['migration plan', 'pricing page', 'navigation']);
const sensitive = /\b(?:no[- ](?:memory|streamient|recall|lookup|search|mcp|saved context)|memory off|opt out|off the record|forget|ignore|without|do not|don['’]t|never|private|confidential|sensitive|secrets?|credentials?|passwords?|tokens?|api key|customer|patient|medical|ssn|credit card|passport|personal data|salary|attachments?|transcripts?)\b/i;
const refusal = /\b(?:(?:skip|avoid|disable|bypass|stop|turn off|exclude|omit|refrain from|no need to)\b[^.!?]*\b(?:memory|streamient|recall|lookup|search|mcp|saved context|prior context)\b|(?:memory|streamient|recall|lookup|search|mcp)\s+(?:is\s+)?(?:(?:turned |switched )?off|disabled|unnecessary|not (?:needed|required))\b|(?:this chat|this prompt|this message|current context)\s+(?:only|alone)\b|(?:use|answer from|rely on) only (?:this|the current) (?:chat|prompt|message|context)\b)/i;

const questionStart = /^(?:what|when|why|how|which|where|do|does|did|is|are|can|could|should|have|has|will|would|were|was) /i;
const qualifiers = 'production staging development testing practice general';
const unrecognizedQualifier = new RegExp(`\\bin (?!(?:${qualifiers.replaceAll(' ', '|')})\\b)`);
const glue = new Set(`a about after again agree agreed also an and any apply are as at be before by can changed choice choose could decide decided decision decisions did do does during each explain for from had handle has have how i if in into is it its keep manage may me more most much of on or our perform please previously really recently run same set should so some still than that the their them there these they this those to under up use used using usually was we were what when where which why will with work works would you your ${qualifiers}`.split(' '));
// A local vocabulary of common work subjects. Unknown words can be names or private identifiers.
const subjects = new Set(`access accounting alert allocation approval archive audit automatic automation backup billing branch budget build cache cadence calendar capacity catalog change checklist cleanup client code codex collaboration communication compliance configuration connection contract cost coverage database deadline debug delivery dependency deploy deployment design documentation downtime encryption endpoint environment escalation estimate event export feedback frequency governance guide handoff hosting import incident indexing infrastructure integration inventory iteration latency launch licensing lifecycle load logging maintenance merge migration monitoring notification onboarding operation ownership package pagination payment performance permission pipeline planning plugin policy priority procedure process provisioning quality quota rate recall recovery refresh reliability release replication reporting retention retry review roadmap rollback routing schedule scheduling search security service setup sharing shipping signup storage support sync template tenancy test timeout tooling training upgrade usage validation version workflow`.split(' '));

function words(text) {
	return text.toLowerCase().match(/[a-z][a-z-]*/g) ?? [];
}

export function stem(word) {
	if (subjects.has(word) || !word.endsWith('s')) return word;
	return [word.slice(0, -1), word.replace(/ies$/, 'y'), word.replace(/es$/, '')].find(form => subjects.has(form)) ?? word;
}

function derive(prompt) {
	prompt = prompt.replace(/\bCodex plugins?\b/gi, phrase => phrase.toLowerCase());
	if (!questionStart.test(prompt) || !/^[A-Za-z][a-z ,]+\?$/.test(prompt) ||
		/\bcodex\b(?! plugins?\b)/i.test(prompt) ||
		/\b(?:logs?|logging output|trace|stack|dump|payload|message body|email|file contents|named|called)\b/i.test(prompt) ||
		/\b(?:did|does) (?!we\b|you\b)\w+ (?:decide|agree|choose)\b/i.test(prompt)) return;
	const terms = [...new Set(words(prompt).filter(word => !glue.has(word)).map(stem))];
	if (terms.length && terms.length <= 3 && terms.every(word => subjects.has(word))) return terms.join(' ');
}

function deriveInstruction(prompt) {
	const phrase = instruction.exec(prompt)?.[1];
	if (!phrase) return;
	if (instructionPhrases.has(phrase)) return phrase;
	const terms = [...new Set(phrase.split(' ').map(stem))];
	if (terms.every(term => subjects.has(term))) return terms.join(' ');
}

export function isTaskResume(prompt) {
	return typeof prompt === 'string' && taskResume.test(prompt.trim()) &&
		!sensitive.test(prompt) && !refusal.test(prompt);
}

export function choose(prompt, repository, retained) {
	const shared = repository.shared === true;
	const blocked = shared || (retained?.scope !== undefined && retained.scope !== repository.defaultProject) ? { scope: null } : {};
	if (typeof prompt !== 'string' || prompt.length > 240 || !/^[a-z ,.?!:'-]{2,240}$/i.test(prompt) ||
		sensitive.test(prompt) || refusal.test(prompt)) return blocked;

	const mode = repository.topicMode ?? 'configured';
	const derived = mode === 'derived';
	if (mode !== 'configured' && !derived) return blocked;
	if (shared ? !derived || repository.defaultProject !== undefined : repository.defaultProject === undefined) return blocked;

	prompt = prompt.trim();
	const projects = repository.projects ?? {};
	const explicit = (shared && /^([a-z-]+): +/i.exec(prompt)) || /^(?:in|regarding|for) ([a-z-]+), +/i.exec(prompt);
	if (explicit) prompt = prompt.slice(explicit[0].length);
	const continuing = followUp.test(prompt);
	const inherited = retained?.scope === undefined ? repository.defaultProject : retained.scope;
	const scope = explicit ? explicit[1].toLowerCase() : !shared || continuing ? inherited : undefined;
	const subject = prompt;
	if (derived && scope === 'streamient' && (!shared || questionStart.test(prompt))) prompt = prompt.replace(streamientCodexPlugin, '$1');
	if (prompt.includes(':') || /^(?:in|regarding|for)\b/i.test(prompt) || /\b(?:regarding|projects?|workspaces?|accounts?|switch to|across|both|scope)\b/i.test(prompt) ||
		(shared && !continuing && /,|\b(?:and|or)\b/i.test(prompt)) ||
		words(prompt).some(word => Object.hasOwn(projects, word))) return blocked;

	const action = derived && deriveInstruction(subject);
	const replayable = Boolean(action || continuing);
	if (!alias.test(scope ?? '') || !Object.hasOwn(projects, scope) || !id.test(projects[scope]?.id ?? '')) {
		return explicit ? blocked : { ...blocked, replayable };
	}
	const project = projects[scope];
	const selection = { scope, projectId: project.id };
	const missed = shared ? blocked : selection;
	const normalized = words(prompt).join(' ');
	const topics = Array.isArray(project.topics) ? project.topics.filter(value => typeof value === 'string' && topicPhrase.test(value)) : [];
	if (continuing) {
		if (retained?.scope === scope && retained.topic && (derived || topics.includes(retained.topic))) return { ...selection, topic: retained.topic, derived };
		return { ...missed, replayable };
	}
	const matches = [...new Set(topics.filter(topic => ` ${normalized} `.includes(` ${topic} `)))];
	const configuredTopic = matches.length === 1 && normalized !== matches[0] ? matches[0] : undefined;
	const resume = !explicit && conjunction.test(subject) && taskResume.exec(subject)?.[1];
	if (resume) {
		// An unrecognized leading task may name projects absent from the local aliases.
		if (derived) {
			const leading = words(resume.split(conjunction, 1)[0]).filter(word => !glue.has(word));
			if (!leading.length || leading.some(word => !subjects.has(stem(word)))) return blocked;
		} else if (!configuredTopic || !new RegExp(`^(?:the )?${configuredTopic}(?: (?:and|or) |$)`).test(words(resume).join(' '))) return blocked;
	}
	if (unrecognizedQualifier.test(normalized) && (!derived || /\bin (?!the )\w+(?:[?.!]|$)/i.test(prompt))) return missed;
	const suffix = /\bfor ([a-z-]+)$/.exec(normalized);
	if (!derived && suffix && !qualifiers.split(' ').includes(suffix[1]) && !matches.includes(suffix[1])) return blocked;
	const topic = derived ? action || derive(prompt) : configuredTopic;
	return topic ? { ...selection, topic, derived } : missed;
}
