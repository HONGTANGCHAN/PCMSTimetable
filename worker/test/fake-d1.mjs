// ============================================================
// 離線測試用的 in-memory 假 D1（只在 Node 測試裡使用，不會部署到 Cloudflare）
// 支援 Worker 實際會發出的 SQL 語句，行為對齊 D1：
//   · unique 衝突會拋出 "UNIQUE constraint failed"
//   · batch() 逐句執行並回傳每句的結果
// ============================================================

export function createFakeD1() {
    const state = {
        users: [], timetables: [], class_timetables: [],
        quizzes: [], global_events: [], feedback: [], seq: 0
    };

    class Statement {
        constructor(query, args = []) {
            this.query = query;
            this.args = args;
        }

        bind(...args) {
            return new Statement(this.query, args);
        }

        async first() {
            const q = this.query;
            if (q.includes('FROM users WHERE username = ?')) {
                return state.users.find(u => u.username === this.args[0]) || null;
            }
            if (q.includes('FROM users WHERE id = ?')) {
                return state.users.find(u => u.id === this.args[0]) || null;
            }
            if (q.includes('FROM global_events WHERE id = ?')) {
                return state.global_events.find(e => e.id === this.args[0]) || null;
            }
            if (q.includes('FROM feedback WHERE id = ?')) {
                return state.feedback.find(item => item.id === this.args[0]) || null;
            }
            throw new Error('fake-d1 first() 未支援：' + q);
        }

        async all() {
            const q = this.query;
            if (q.includes('FROM users WHERE username = ? OR LOWER(display_name) = ?')) {
                const identifier = String(this.args[0] || '').toLowerCase();
                const matches = state.users.filter(user =>
                    String(user.username || '').toLowerCase() === identifier ||
                    String(user.display_name || '').toLowerCase() === identifier
                ).sort((a, b) => {
                    const aExact = String(a.username || '').toLowerCase() === identifier ? 0 : 1;
                    const bExact = String(b.username || '').toLowerCase() === identifier ? 0 : 1;
                    return aExact - bExact;
                });
                return {
                    results: matches.slice(0, 2)
                };
            }
            if (q.includes('FROM timetables')) {
                return { results: state.timetables.filter(t => t.user_id === this.args[0]) };
            }
            if (q.includes('FROM class_timetables')) {
                const className = this.args.length ? this.args[0] : '';
                const list = state.class_timetables
                    .filter(row => !className || row.class_name === className)
                    .slice()
                    .sort((a, b) => (a.day_of_week - b.day_of_week) || (a.period - b.period));
                return { results: list };
            }
            if (q.includes('FROM quizzes')) {
                return { results: state.quizzes.filter(t => t.user_id === this.args[0]) };
            }
            if (q.includes('FROM global_events')) {
                const classFilter = this.args.length ? this.args[0] : '';
                const holidayOnly = q.includes("type = 'holiday'");
                const list = state.global_events
                    .filter(e => !holidayOnly || e.type === 'holiday')
                    .filter(e => !classFilter || !e.target_class || e.target_class === classFilter)
                    .slice()
                    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
                return { results: list };
            }
            if (q.includes('FROM feedback')) {
                const limitMatch = /LIMIT\s+(\d+)/i.exec(q);
                const limit = limitMatch ? Number(limitMatch[1]) : state.feedback.length;
                const list = state.feedback
                    .slice()
                    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
                    .slice(0, limit);
                return { results: list };
            }
            throw new Error('fake-d1 all() 未支援：' + q);
        }

        async run() {
            return this.exec();
        }

        exec() {
            const q = this.query;

            if (q.includes('INSERT INTO users')) {
                const [id, username, password_hash, display_name, created_at] = this.args;
                if (state.users.some(u => u.username === username)) {
                    throw new Error('UNIQUE constraint failed: users.username');
                }
                state.users.push({
                    id, username, password_hash, display_name, created_at,
                    role: 'user', class_name: null
                });
                return { meta: {} };
            }

            if (q.includes('UPDATE users SET class_name')) {
                const [class_name, id] = this.args;
                const row = state.users.find(u => u.id === id);
                if (!row) return { meta: { changes: 0 } };
                row.class_name = class_name;
                return { meta: { changes: 1 } };
            }

            if (q.includes('DELETE FROM timetables')) {
                state.timetables = state.timetables.filter(t => t.user_id !== this.args[0]);
                return { meta: {} };
            }

            if (q.includes('INSERT INTO timetables')) {
                const [user_id, day_of_week, period, subject, teacher, room, start_time, end_time, created_at, updated_at] = this.args;
                state.timetables.push({
                    id: ++state.seq, user_id, day_of_week, period, subject,
                    teacher, room, start_time, end_time, created_at, updated_at
                });
                return { meta: { last_row_id: state.seq } };
            }

            if (q.includes('DELETE FROM class_timetables')) {
                state.class_timetables = state.class_timetables.filter(row => row.class_name !== this.args[0]);
                return { meta: {} };
            }

            if (q.includes('INSERT INTO class_timetables')) {
                const [id, class_name, day_of_week, period, subject, teacher, room, start_time, end_time, note, updated_at] = this.args;
                state.class_timetables.push({
                    id, class_name, day_of_week, period, subject,
                    teacher, room, start_time, end_time, note, updated_at
                });
                return { meta: {} };
            }

            if (q.includes('INSERT INTO quizzes')) {
                const [user_id, subject, date, score, created_at] = this.args;
                const id = ++state.seq;
                state.quizzes.push({ id, user_id, subject, date, score, created_at });
                return { meta: { last_row_id: id } };
            }

            if (q.includes('INSERT INTO global_events')) {
                const [id, type, title, date, end_date, target_class, created_by, created_at] = this.args;
                state.global_events.push({ id, type, title, date, end_date, target_class, created_by, created_at });
                return { meta: {} };
            }

            if (q.includes('UPDATE global_events')) {
                const [type, title, date, end_date, target_class, id] = this.args;
                const row = state.global_events.find(e => e.id === id);
                if (!row) return { meta: { changes: 0 } };
                Object.assign(row, { type, title, date, end_date, target_class });
                return { meta: { changes: 1 } };
            }

            if (q.includes('DELETE FROM global_events')) {
                const before = state.global_events.length;
                state.global_events = state.global_events.filter(e => e.id !== this.args[0]);
                return { meta: { changes: before - state.global_events.length } };
            }

            if (q.includes('INSERT INTO feedback')) {
                const [id, email, type, content, status, created_at] = this.args;
                state.feedback.push({
                    id, email, type, content, status,
                    reply_content: null, replied_by: null, replied_at: null, created_at
                });
                return { meta: {} };
            }

            if (q.includes('UPDATE feedback SET status = ?')) {
                const [status, reply_content, replied_by, replied_at, id] = this.args;
                const row = state.feedback.find(item => item.id === id);
                if (!row) return { meta: { changes: 0 } };
                Object.assign(row, { status, reply_content, replied_by, replied_at });
                return { meta: { changes: 1 } };
            }

            if (q.includes('DELETE FROM feedback')) {
                const before = state.feedback.length;
                state.feedback = state.feedback.filter(item => item.id !== this.args[0]);
                return { meta: { changes: before - state.feedback.length } };
            }

            throw new Error('fake-d1 run() 未支援：' + q);
        }
    }

    const DB = {
        prepare(query) {
            return new Statement(query);
        },
        async batch(statements) {
            return statements.map(statement => statement.exec());
        }
    };

    return { DB, state };
}

export function createFakeKV() {
    const values = new Map();
    const state = { values, lastPut: null };

    return {
        KV: {
            async get(key) {
                const entry = values.get(String(key));
                if (!entry) return null;
                if (entry.expiresAt && entry.expiresAt <= Date.now()) {
                    values.delete(String(key));
                    return null;
                }
                return entry.value;
            },
            async put(key, value, options) {
                const opts = options || {};
                state.lastPut = {
                    key: String(key),
                    value: String(value),
                    expirationTtl: opts.expirationTtl
                };
                values.set(String(key), {
                    value: String(value),
                    expiresAt: opts.expirationTtl ? Date.now() + Number(opts.expirationTtl) * 1000 : null
                });
            },
            async delete(key) {
                values.delete(String(key));
            }
        },
        state
    };
}
