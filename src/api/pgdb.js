import express from 'express';
import bcrypt from 'bcrypt';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import { TZDate } from "@date-fns/tz";
import { promises as fsp } from 'fs';
import path from 'path';
import pg from 'pg';
import SQL from 'sql-template-strings'
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';

export const pgdb = new pg.Pool({
    host: 'refringe-pg',
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD
});

const logDB = open({
    filename: path.join('/app-logs', 'refringe-logs.sqlite'),
    driver: sqlite3.Database,
});

logDB.then(logdb => logdb.run(`
  create table if not exists events (
    id integer primary key,
    userid uuid,
    op text,
    tblid text,
    tbl text,
    sql text,
    context jsonb
  )
`));

pgdb.logEvent = async (userid, op, context, tbl=null, sql=null, id=null) => {
    const { password, passhash, ...scrubbed } = context || {};
    const jsonContext = JSON.stringify(scrubbed, null, 2);
    console.log(`${op} ${tbl}: ${id}\n${jsonContext}\n`);
    (await logDB).run(SQL`insert into events (userid, op, tblid, tbl, sql, context) values (${userid}, ${op}, ${id}, ${tbl}, ${sql?.text}, ${jsonContext})`);
};

export const logged = req => ({
    add: async (tbl, context, q) => {
        await pgdb.logEvent(req.auth?.u ?? null, 'I', context, tbl, q);
        const result = await pgdb.query(q);
        return result.rows[0];
    },
    update: async (tbl, id, context, q) => {
        await pgdb.logEvent(req.auth?.u ?? null, 'U', { ...context, id }, tbl, q, id);
        const result = await pgdb.query(q);
        return result.rows[0];
    },
    upsert: async (tbl, context, q) => {
        await pgdb.logEvent(req.auth?.u ?? null, 'P', context, tbl, q);
        const result = await pgdb.query(q);
        return result.rows[0];
    },
    delete: async (tbl, id, q, context) => {
        if (!context && id && !Array.isArray(id)) {
            const query = SQL`select *`;
            query.append(` from ${tbl}`);
            query.append(SQL` where id=${id}`);
            context = await pgdb.query(query);
        }
        await pgdb.logEvent(req.auth?.u ?? null, 'D', context ?? { id }, tbl, q, id);
        if (q) await pgdb.query(q);
    }
});

export const powerless = {
    add: async (tbl, context, q) => context,
    update: async (tbl, id, context, q) => context,
    upsert: async (tbl, context, q) => context,
    delete: async (tbl, id, q, context) => {}
};

for (const tbl of ['migrations', 'seeds']) {
    const result = await pgdb.query('select name from ' + tbl);
    const scripts = new Set(result.rows.map(r => r.name));
    const dir = await fsp.readdir('./' + tbl);
    dir.sort();
    for (const fn of dir) {
        if (scripts.has(fn)) continue;
        console.log(tbl, ':', fn);
        const txt = await fsp.readFile(path.join('./' + tbl, fn), { encoding: 'utf-8' });
        await pgdb.query(txt);
        await pgdb.query(`insert into ${tbl} (name) values ('${fn}');`);
    }
}
