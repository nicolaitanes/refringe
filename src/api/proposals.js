import express from 'express';
import multer from 'multer';
import SQL from 'sql-template-strings'
import { CalendarsDB } from './calendars.js';
import { logged, pgdb } from './pgdb.js';
import { nestQuestions, QuestionsDB } from './questions.js';
import { renderTemplate } from './templates.js';
import { writeLocalJsonDates } from './time.js';

const upload = multer();

export class ProposalsDB {
    constructor(req) {
        this.logged = logged(req);
    }
    async list(q) {
        try {
            const query = SQL`select p.*, u.fullname from proposals p join users u on p.userid = u.id where u.active = true`;
            if (q.active) query.append(SQL` and p.active = true`);
            if (q.userid) query.append(SQL` and p.userid = ${q.userid}`);
            query.append(SQL` order by p.id desc`);
            const result = await pgdb.query(query);
            return result.rows;
        } catch (err) { console.error(err); }
        return [];
    }
    async get(id) {
        try {
            const result = await pgdb.query(SQL`select * from proposals where id = ${id}`);
            return result.rows[0];
        } catch (err) { console.error(err); }
    }
    async add(q) {
        try {
            return await this.logged.add('proposals', q, SQL`insert into proposals (
            userid, title, stagename, allcalendars, active
        ) values (
            ${q.userid}, ${q.title?.trim()}, ${q.stagename || null}, ${!!q.allcalendars}, ${q.active || true}
        ) returning *`);
        } catch (err) { console.error(err); }
    }
    async update(id, q) {
        try {
            return await this.logged.update('proposals', id, q, SQL`update proposals set
                title = ${q.title?.trim()},
                stagename = ${q.stagename?.trim()},
                allcalendars = ${!!q.allcalendars},
                active = ${q.active},
                updated = now()
            where id=${id}`
            );
        } catch (err) { console.error(err); }
    }
};

function parseProposal(body) {
    return {
        userid: body.userid ? `${body.userid}` : null,
        title: `${body.title || ''}`,
        stagename: `${body.stagename || ''}`,
        description: `${body.description || ''}`,
        allcalendars: !!body.allcalendars,
        active: !!body.active
    };
}

export const router = express.Router();
router.use(express.json()); // body can be json
router.use(upload.none());  // or multipart form data

router.get('/new', async (req, res) => {
    const calendarsDB = new CalendarsDB(req);
    const questionsDB = new QuestionsDB(req);
    const questions = nestQuestions(await questionsDB.list({ active: true, forproposal: true }));
    const events = await calendarsDB.list({ active: true, current: true });
    return renderTemplate(writeLocalJsonDates({ template: 'proposal-new', questions, events }))(req, res);
});

router.get('/', async (req, res) => {
    const calendarsDB = new CalendarsDB(req);
    const proposalsDB = new ProposalsDB(req);
    const questionsDB = new QuestionsDB(req);
    const proposals = await proposalsDB.list({
        active: true,
        ...req.query
    });
    for (const proposal of proposals) proposal.updated = proposal.updated.toISOString().slice(0, 19);
    if (req.headers.accept?.includes('application/json')) return res.json({ proposals });
    await Promise.all(proposals.map(async p => {
        p.questions = nestQuestions(await questionsDB.listAnswers({ proposalid: p.id }));
    }));
    return renderTemplate(writeLocalJsonDates({ template: 'proposals', proposals }))(req, res);
});

router.get('/:id', async (req, res) => {
    const calendarsDB = new CalendarsDB(req);
    const proposalsDB = new ProposalsDB(req);
    const questionsDB = new QuestionsDB(req);
    const proposal = await proposalsDB.get(req.params.id);
    if (!proposal) return res.status(404).send('Not Found');
    if (!req.auth || (req.auth.l > 10 && req.auth.u !== proposal.userid)) return res.status(403).send('Forbidden');
    // if json requested, return json
    if (req.headers.accept?.includes('application/json')) return res.json(proposal);
    // otherwise render with template
    const questions = nestQuestions(await questionsDB.listAnswers({ proposalid: req.params.id }));
    const events = await calendarsDB.listLinked('proposal', req.params.id, true);
    for (const ev of events) ev.name = ev.publicname || ev.name;
    return renderTemplate(writeLocalJsonDates({ template: 'proposal-edit', proposal, questions, events }))(req, res);
});

router.post('/', async (req, res) => {
    const calendarsDB = new CalendarsDB(req);
    const proposalsDB = new ProposalsDB(req);
    const questionsDB = new QuestionsDB(req);
    try {
        pgdb.logEvent(req.auth.u, 'proposal', req.body);
        
        const proposal = parseProposal(req.body);
        const newProposal = await proposalsDB.add({ ...proposal, userid: req.auth.u });

        const questions = await questionsDB.list({ active: true, forproposal: true });
        await Promise.all(questions.map(async (q) => {
            if (q.fieldname in req.body && req.body[q.fieldname]) {
                await questionsDB.addOrUpdateAnswer({ questionid: q.id, proposalid: newProposal.id, answer: req.body[q.fieldname] || null });
            }
        }));

        const events = await calendarsDB.list({ active: true, current: true });
        for (const ev of events) {
            if (('c_' + ev.id) in req.body && req.body['c_'+ev.id]) {
                await calendarsDB.link(ev.id, 'proposal', newProposal.id);
            }
        }

        if (req.headers.accept?.includes('application/json')) return res.json(newProposal);
        return res.redirect(303, '/menu');
    } catch (err) {
        console.error(err);
        return res.status(503).send('Unknown Error');
    }
});

router.post('/:id', async (req, res) => {
    const calendarsDB = new CalendarsDB(req);
    const proposalsDB = new ProposalsDB(req);
    const questionsDB = new QuestionsDB(req);
    try {
        const savedProposal = await proposalsDB.get(req.params.id);
        pgdb.logEvent(req.auth.u, 'proposal edit', req.body, null, null, req.params.id);
        
        const proposal = parseProposal(req.body);
        if (req.auth.l > 10 && req.auth.u !== savedProposal.userid) return res.status(403).send('Forbidden');
        await proposalsDB.update(req.params.id, proposal);

        const answers = await questionsDB.listAnswers({ proposalid: req.params.id });
        await Promise.all(answers.map(async (q) => {
            if (q.fieldname in req.body && (req.body[q.fieldname] || null) !== q.answer) {
                await questionsDB.addOrUpdateAnswer({ questionid: q.id, proposalid: req.params.id, answer: req.body[q.fieldname] || null });
            }
        }));

        const events = await calendarsDB.listLinked('proposal', req.params.id, true);
        for (const ev of events) {
            if (('c_' + ev.id) in req.body !== ev.active) {
                if (ev.active) await calendarsDB.unlink(ev.id, 'proposal', req.params.id);
                else await calendarsDB.link(ev.id, 'proposal', req.params.id);
            }
        }
        // TODO handle link status if present
        
        if (req.headers.accept?.includes('application/json')) return res.json(proposal);
        return res.redirect(303, '/menu');
    } catch (err) {
        console.error(err);
        return res.status(503).send('Unknown Error');
    }
});
