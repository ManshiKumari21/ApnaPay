
const jwt = require('jsonwebtoken');
const db = require('../config/db');

const adminAuthMiddleware = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;

        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({
                success: false,
                message: 'Admin authorization token is required.'
            });
        }

        const token = authHeader.split(' ')[1];
        const secret = process.env.ADMIN_JWT_SECRET;

        if (!secret) {
            return res.status(500).json({
                success: false,
                message: 'Admin authentication configuration error.'
            });
        }

        const decoded = jwt.verify(token, secret);

        if (decoded.type !== 'admin' || !decoded.adminId) {
            return res.status(401).json({
                success: false,
                message: 'Invalid admin access token.'
            });
        }

        // Check current admin status in database
        const [admins] = await db.execute(
            `SELECT id, role, status
             FROM admins
             WHERE id = ?
             LIMIT 1`,
            [decoded.adminId]
        );

        if (!admins.length || admins[0].status !== 'active') {
            return res.status(403).json({
                success: false,
                message: 'Admin account is inactive or unavailable.'
            });
        }

        req.admin = {
            adminId: admins[0].id,
            role: admins[0].role
        };

        next();

    } catch (error) {
        if (
            error.name === 'TokenExpiredError' ||
            error.name === 'JsonWebTokenError'
        ) {
            return res.status(401).json({
                success: false,
                message: 'Invalid or expired admin access token.'
            });
        }

        console.error('Admin Middleware Error:', error.message);

        return res.status(500).json({
            success: false,
            message: 'Admin authentication failed.'
        });
    }
};

const requireAdminPermission = (...allowedPermissions) => async (req, res, next) => {
    try {
        if (!req.admin || !req.admin.adminId) {
            return res.status(401).json({
                success: false,
                message: 'Admin authentication is required.'
            });
        }

        const role = String(req.admin.role || '').trim().toLowerCase();
        if (['superadmin', 'super_admin'].includes(role)) {
            return next();
        }

        const [perms] = await db.execute(
            `SELECT permission_key FROM roles_permissions WHERE LOWER(role_name) = ?`,
            [role]
        );
        const granted = new Set(perms.map((p) => String(p.permission_key).toLowerCase()));
        if (granted.has('all_access') || allowedPermissions.some((p) => granted.has(String(p).toLowerCase()))) {
            return next();
        }

        return res.status(403).json({
            success: false,
            message: 'You do not have permission to perform this administrative action.'
        });
    } catch (error) {
        console.error('Admin Permission Check Error:', error.message);
        return res.status(500).json({
            success: false,
            message: 'Failed to verify admin permissions.'
        });
    }
};

adminAuthMiddleware.requireAdminPermission = requireAdminPermission;
module.exports = adminAuthMiddleware;
