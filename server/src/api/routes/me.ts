import type { FastifyInstance } from 'fastify';
import { getSettings } from '../../services/settings.js';
import { findTeacherById } from '../../services/teachers.js';

export async function registerMeRoutes(app: FastifyInstance) {
  app.get('/api/me', async (request) => {
    const settings = await getSettings();
    const user = request.authUser;
    // Teachers see whether the bot will ask them for a photo.
    const teacher = user.role === 'teacher' && user.teacherId ? await findTeacherById(user.teacherId) : undefined;
    return { user, settings, photo_required: teacher ? teacher.photo_required : true };
  });
}
