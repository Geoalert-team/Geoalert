from rest_framework.permissions import BasePermission


class IsSystemAdmin(BasePermission):
    def has_permission(self, request, view):
        return (
            request.user.is_authenticated and
            hasattr(request.user, 'role') and
            request.user.role is not None and
            request.user.role.name == 'System_Admin'
        )


class IsDRRMOOfficer(BasePermission):
    def has_permission(self, request, view):
        if not request.user.is_authenticated:
            return False
        if not hasattr(request.user, 'role') or request.user.role is None:
            return False
        return request.user.role.name in ['DRRMO_Officer', 'System_Admin']


class IsBarangayPersonnel(BasePermission):
    def has_permission(self, request, view):
        if not request.user.is_authenticated:
            return False
        if not hasattr(request.user, 'role') or request.user.role is None:
            return False
        return request.user.role.name in [
            'Barangay_Personnel', 'DRRMO_Officer', 'System_Admin'
        ]


# Who does what with incident reports:
#
#   Barangay personnel  file reports of any type, for their own barangay.
#   BFP personnel       file, validate or reject, and resolve fire reports,
#                       and nothing else; they see and export fire history.
#   DRRMO officers      validate or reject, and resolve, floods, landslides
#                       and every other type but fire. They don't file
#                       reports. They still see the fires, and give the
#                       second approval on an Extreme alert of any type.
#   System admins       process what DRRMO officers do, and may file.
#
# Every view that decides, closes or withdraws asks handles() about the
# report or zone in hand; filing a report asks may_report().
BFP_ROLE = 'BFP_Personnel'
OFFICER_ROLES = ('DRRMO_Officer', 'System_Admin')
REPORTERS = ('Barangay_Personnel', BFP_ROLE, 'System_Admin')

# Hazard type names, lower case. The website keeps the same list
# (frontend/src/utils/roles.js).
BFP_HAZARDS = ('fire',)


def is_bfp(user):
    role = getattr(user, 'role', None)
    return role is not None and role.name == BFP_ROLE


def type_key(hazard_type):
    """A HazardType or its name as a lower-case name; '' for none."""
    return (getattr(hazard_type, 'name', hazard_type) or '').strip().lower()


def is_bfp_hazard(hazard_type):
    return type_key(hazard_type) in BFP_HAZARDS


def handles(user, hazard_type):
    """
    Whether this account processes (decides, closes, withdraws) a report or
    hazard of this type: BFP personnel fires, DRRMO officers and admins
    every other type (floods, landslides).
    """
    role = getattr(getattr(user, 'role', None), 'name', None)
    if role == BFP_ROLE:
        return is_bfp_hazard(hazard_type)
    return role in OFFICER_ROLES and not is_bfp_hazard(hazard_type)


def may_report(user, hazard_type=None):
    """
    Whether this account files incident reports, and with a hazard_type one
    of that type: barangay personnel and admins any type, BFP personnel
    fires only, DRRMO officers none.
    """
    role = getattr(getattr(user, 'role', None), 'name', None)
    if role not in REPORTERS:
        return False
    return hazard_type is None or role != BFP_ROLE or is_bfp_hazard(hazard_type)


REPORT_REFUSED = "DRRMO officers don't file reports. Barangay personnel and the BFP do."
BFP_REPORTS_FIRES = ('BFP personnel report fires only. Floods, landslides and other hazards '
                     'are reported by barangay personnel.')


class IsBFPPersonnel(BasePermission):
    """
    Views shared by BFP personnel and DRRMO officers and admins. A view that
    decides, closes or withdraws still checks handles() for the type.
    """
    def has_permission(self, request, view):
        if not request.user.is_authenticated:
            return False
        if not hasattr(request.user, 'role') or request.user.role is None:
            return False
        return request.user.role.name in [
            BFP_ROLE, 'DRRMO_Officer', 'System_Admin'
        ]


class IsAnalyticsViewer(BasePermission):
    """
    Reports & Analytics and Trend Analysis: DRRMO officers and admins, and
    BFP personnel, who read the same figures to plan their response.
    """
    def has_permission(self, request, view):
        role = getattr(getattr(request.user, 'role', None), 'name', None)
        return request.user.is_authenticated and role in (*OFFICER_ROLES, BFP_ROLE)


def refused_text(hazard_type):
    """Why a report or hazard of this type isn't this account's to process."""
    if is_bfp_hazard(hazard_type):
        return 'Fire reports are processed by the BFP.'
    return 'Flood, landslide and other reports are processed by the DRRMO.'
