import express from 'express';
import multer from 'multer';
import SQL from 'sql-template-strings'
import { CalendarsDB } from './calendars.js';
import { logged, pgdb } from './pgdb.js';
import { nestQuestions, QuestionsDB } from './questions.js';
import { renderTemplate } from './templates.js';
import { writeLocalJsonDates } from './time.js';

const upload = multer();

export class VenuesDB {
    constructor(req) {
        this.logged = logged(req);
    }
    async list(q) {
        try {
            const query = SQL`select v.* from venues v where 1=1`;
            if (q.active) query.append(SQL` and v.active = true`);
            if (q.userid) query.append(SQL` and v.userid = ${q.userid}`);
            query.append(SQL` order by v.name`);
            const result = await pgdb.query(query);
            return result.rows;
        } catch (err) { console.error(err); }
        return [];
    }
    async get(id) {
        try {
            const result = await pgdb.query(SQL`select * from venues where id = ${id}`);
            return result.rows[0];
        } catch (err) { console.error(err); }
    }
    async add(q) {
        return await this.logged.add('venues', q, SQL`insert into venues (
            userid, active, name, owner, allcalendars, address, city, state, zip, latitude, longitude, phone, email, contactperson, referralphone, website
        ) values (
            ${q.userid}, ${q.active || true}, ${q.name?.trim()}, ${q.owner?.trim()}, ${!!q.allcalendars}, ${q.address?.trim()}, ${q.city?.trim()}, ${q.state?.trim()}, ${q.zip?.trim()}, ${q.latitude || null}, ${q.longitude || null}, ${q.phone?.trim()}, ${q.email?.trim()}, ${q.contactperson?.trim()}, ${q.referralphone?.trim()}, ${q.website?.trim()}
        ) returning *`);
    }
    async update(id, q) {
        try {
            return await this.logged.update('venues', id, q, SQL`update venues set
                active = ${!!q.active},
                name = ${q.name.trim()},
                owner = ${q.owner.trim()},
                allcalendars = ${!!q.allcalendars},
                address = ${q.address ? q.address.trim() : null},
                city = ${q.city ? q.city.trim() : null},
                state = ${q.state ? q.state.trim() : null},
                zip = ${q.zip ? q.zip.trim() : null},
                latitude = ${q.latitude || null},
                longitude = ${q.longitude || null},
                phone = ${q.phone ? q.phone.trim() : null},
                email = ${q.email ? q.email.trim() : null},
                contactperson = ${q.contactperson.trim()},
                referralphone = ${q.referralphone.trim()},
                website = ${q.website ? q.website.trim() : null},
                updated = now()
            where id=${id}`
            );
        } catch (err) { console.error(err); }
    }
};

function parseVenue(body) {
    return {
        userid: body.userid ? `${body.userid}` : null,
        active: !!body.active,
        name: `${body.name || ''}`,
        owner: `${body.owner || ''}`,
        allcalendars: !!body.allcalendars,
        address: body.address ? `${body.address}` : null,
        city: body.city ? `${body.city}` : null,
        state: body.state ? `${body.state}` : null,
        zip: body.zip ? `${body.zip}` : null,
        latitude: body.latitude ? parseFloat(body.latitude) : null,
        longitude: body.longitude ? parseFloat(body.longitude) : null,
        phone: body.phone ? `${body.phone}` : null,
        email: body.email ? `${body.email}` : null,
        contactperson: `${body.contactperson || ''}`,
        referralphone: `${body.referralphone || ''}`,
        website: body.website ? `${body.website}` : null
    };
}

export const router = express.Router();
router.use(express.json()); // body can be json
router.use(upload.none());  // or multipart form data

router.get('/new', async (req, res) => {
    const calendarsDB = new CalendarsDB(req);
    const questionsDB = new QuestionsDB(req);
    const questions = nestQuestions(await questionsDB.list({ active: true, forvenue: true }));
    const events = await calendarsDB.list({ active: true, current: true });
    return renderTemplate(writeLocalJsonDates({ template: 'venue-new', questions, events }))(req, res);
});

router.get('/', async (req, res) => {
    const questionsDB = new QuestionsDB(req);
    const venuesDB = new VenuesDB(req);
    const venues = await venuesDB.list({
        ...req.query
    });
    if (req.headers.accept?.includes('application/json')) return res.json({ venues });
    await Promise.all(venues.map(async v => {
        v.questions = nestQuestions(await questionsDB.listAnswers({ venueid: v.id }));
    }));
    return renderTemplate(writeLocalJsonDates({ template: 'venues', venues }))(req, res);
});

router.get('/:id', async (req, res) => {
    const calendarsDB = new CalendarsDB(req);
    const questionsDB = new QuestionsDB(req);
    const venuesDB = new VenuesDB(req);
    const venue = await venuesDB.get(req.params.id);
    if (!venue) return res.status(404).send('Not Found');
    if (!req.auth || (req.auth.l > 10 && req.auth.u !== venue.userid)) return res.status(403).send('Forbidden');
    // if json requested, return json
    if (req.headers.accept?.includes('application/json')) return res.json(venue);
    // otherwise render with template
    const questions = nestQuestions(await questionsDB.listAnswers({ venueid: req.params.id }));
    const events = await calendarsDB.listLinked('venue', req.params.id, true);
    for (const ev of events) ev.name = ev.publicname || ev.name;
    return renderTemplate(writeLocalJsonDates({ template: 'venue-edit', venue, questions, events }))(req, res);
});

router.post('/', async (req, res) => {
    const calendarsDB = new CalendarsDB(req);
    const questionsDB = new QuestionsDB(req);
    const venuesDB = new VenuesDB(req);
    try {
        const venue = parseVenue(req.body);
        if (!venue.name) return res.status(400).send('Name is required');
        if (!venue.address) return res.status(400).send('Address is required');
        
        const newVenue = await venuesDB.add({ ...venue, userid: req.auth.u });

        const questions = await questionsDB.list({ active: true, forvenue: true });
        await Promise.all(questions.map(async (q) => {
            if (q.fieldname in req.body && req.body[q.fieldname]) {
                await questionsDB.addOrUpdateAnswer({ questionid: q.id, venueid: newVenue.id, answer: req.body[q.fieldname] });
            }
        }));

        const events = await calendarsDB.list({ active: true, current: true });
        for (const ev of events) {
            if (('c_' + ev.id) in req.body && req.body['c_'+ev.id]) {
                await calendarsDB.link(ev.id, 'venue', newVenue.id);
            }
        }

        if (req.headers.accept?.includes('application/json')) return res.json(newVenue);
        return res.redirect(303, '/menu');
    } catch (err) {
        console.error(err);
        return res.status(503).send('Unknown Error');
    }
});

router.post('/:id', async (req, res) => {
    const calendarsDB = new CalendarsDB(req);
    const questionsDB = new QuestionsDB(req);
    const venuesDB = new VenuesDB(req);
    try {
        const savedVenue = await venuesDB.get(req.params.id);
        const venue = parseVenue(req.body);
        if (req.auth.l > 10 && req.auth.u !== savedVenue.userid) return res.status(403).send('Forbidden');
        await venuesDB.update(req.params.id, venue);

        const answers = await questionsDB.listAnswers({ venueid: req.params.id });
        await Promise.all(answers.map(async (q) => {
            if (q.fieldname in req.body && (req.body[q.fieldname] || null) !== q.answer) {
                await questionsDB.addOrUpdateAnswer({ questionid: q.id, venueid: req.params.id, answer: req.body[q.fieldname] });
            }
        }));

        const events = await calendarsDB.listLinked('venue', req.params.id, true);
        for (const ev of events) {
            if (('c_' + ev.id) in req.body !== ev.active) {
                if (ev.active) await calendarsDB.unlink(ev.id, 'venue', req.params.id);
                else await calendarsDB.link(ev.id, 'venue', req.params.id);
            }
        }
        // TODO handle link status if present
        
        if (req.headers.accept?.includes('application/json')) return res.json(venue);
        return res.redirect(303, '/menu');
    } catch (err) {
        console.error(err);
        return res.status(503).send('Unknown Error');
    }
});
