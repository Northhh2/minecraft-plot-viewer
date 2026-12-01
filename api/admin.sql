-- Gives a citizen every permission (first permission manager on a fresh database). Edit the name.
INSERT OR IGNORE INTO citizen_permissions (citizen_number, permission)
SELECT c.number, p.permission FROM citizens c, (
    SELECT 'plot.plots' AS permission UNION ALL SELECT 'plot.owner' UNION ALL SELECT 'plot.streets' UNION ALL SELECT 'plot.units'
    UNION ALL SELECT 'plot.lottery' UNION ALL SELECT 'plot.ownership' UNION ALL SELECT 'plot.merges' UNION ALL SELECT 'plot.settings'
    UNION ALL SELECT 'plot.destructive' UNION ALL SELECT 'metro.edit' UNION ALL SELECT 'portal.audit' UNION ALL SELECT 'portal.maintenance'
    UNION ALL SELECT 'portal.permissions'
) p WHERE c.name = 'Northh7000';
