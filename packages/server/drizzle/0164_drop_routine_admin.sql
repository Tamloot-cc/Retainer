-- Nothing calls `retainer_routine_admin` since #229/#230 (an approval
-- sticks). 0163 kept it so the previous code still ran while that migration
-- applied; it has deployed, so it goes now (#231).
DROP FUNCTION public.retainer_routine_admin(uuid,text);
